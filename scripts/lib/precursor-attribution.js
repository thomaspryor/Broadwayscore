'use strict';

/**
 * Pure decisions about which show an award-source row belongs to (BRO-10106).
 *
 * Attribution bugs these rules close, all found while adding the Drama Desk
 * "Unique Theatrical Experience" category:
 *
 *  1. Production awards name a SHOW as the winner. When that show was not on the
 *     site, enrich treated the title as a person's name and handed the win to the
 *     next nominee it could find (Harry Potter's Evening Standard Best Play was
 *     credited to The Father; Pass Over's Lortel to Slave Play).
 *  2. A Broadway show could absorb awards of an unrelated production of the same
 *     title from any year (Becky Shaw 2026 carried the 2009 nominations).
 *  3. A person's win slid past their own untracked show to a losing one.
 */

const { normalizeTitle } = require('./title-match');

/** Ceremonies whose source rows always hold show titles, acting awards included. */
const SHOW_TITLED_CEREMONIES = new Set(['criticsCircle', 'eveningStandard', 'whatsOnStage', 'oba']);

const PRODUCTION_CATEGORY = new RegExp(
  '^(?:outstanding|best|distinguished)?\\s*(?:'
  + '(?:new )?(?:american )?(?:broadway |off-broadway )?(?:musical|play)s?(?: \\(.*\\))?'
  + '|production of an? .+'
  + '|revival(?: of an? .+)?'
  + '|(?:musical|play) revival'
  + '|revue|adaptation|family show|solo show|new score'
  + '|unique theatrical experience|alternative theat(?:er|re) experience'
  + ')$', 'i');

/** Does this category's winner cell hold a show title (never a person)? */
function winnerIsAlwaysShow(ceremonyKey, category) {
  return SHOW_TITLED_CEREMONIES.has(ceremonyKey) || PRODUCTION_CATEGORY.test(String(category || '').trim());
}

/** Longest Off-Broadway to Broadway gap we still treat as the same production. */
const MAX_TRANSFER_YEARS = 5;
/** Same staging, same cast, delayed: award years stay with the Broadway run. */
const LATE_TRANSFERS = new Set(['between-riverside-and-crazy-2022']);

/**
 * May an award given in `sourceYear` belong to a Broadway show of `tonySeason`
 * ("2025-26")? Off-Broadway honors come before the transfer, never long after it.
 */
function isPlausibleTransfer(sourceYear, tonySeason, showId) {
  if (LATE_TRANSFERS.has(showId)) return true;
  const start = parseInt(String(tonySeason || '').slice(0, 4), 10);
  if (!sourceYear || Number.isNaN(start)) return true;
  const gap = start + 1 - sourceYear;
  return gap >= -1 && gap <= MAX_TRANSFER_YEARS;
}

/**
 * Index of the show a person won for. Category pages list a year as
 * [winner, winner's show, losing show, losing show, ...]: only winners are named,
 * so the entry right after the winner is their show, tracked by us or not. Other
 * winners (shared or tied awards) can sit in between. Never look further: the old
 * code did, and gave 180-odd acting and design wins to the next losing show we
 * had a page for (Viola Davis's Intimate Apparel win went to A Raisin in the Sun).
 */
function pairedShowIndex(nominees, winnerIndex, winnerNames) {
  const people = new Set(winnerNames.map(normalizeTitle));
  let i = winnerIndex + 1;
  while (i < nominees.length && people.has(normalizeTitle(nominees[i]))) i++;
  return i < nominees.length ? i : -1;
}

const US_CEREMONIES = new Set(['dramadesk', 'outerCriticsCircle', 'dramaLeague', 'lortel', 'oba', 'obie', 'nyDramaCritics', 'pulitzer']);

/** Pulitzer and Critics' Circle prizes go to the play itself, whichever staging came later. */
function honorsTheScript(ceremonyKey) {
  return ceremonyKey === 'pulitzer' || ceremonyKey === 'nyDramaCritics';
}

const isNewYorkCeremony = (ceremonyKey) => US_CEREMONIES.has(ceremonyKey);

/** New York awards go to New York runs, London awards to London runs. */
function marketFits(ceremonyKey, showCategory) {
  const london = showCategory === 'west-end' || showCategory === 'off-west-end';
  return US_CEREMONIES.has(ceremonyKey) ? !london : london;
}

/**
 * Take back wins whose stored winner name the source credits elsewhere. Every
 * wrong win leaves that fingerprint: a name from this category's winner list on
 * a show the source never paired it with. Wins with no stored name, or a name the
 * source has never listed, are left alone. Mutates; returns the removed keys.
 *
 * @param {Map<string, Set<string>>} winnersByCategory category -> normalized winner names in the source
 * @param {Set<string>} supported "showId|category|normalized name" pairs the source backs
 * @param {Set<string>} titleWins "showId|category" wins the source backs by show title
 */
function reconcileWinnerNames(awardsShows, ceremonyKey, winnersByCategory, supported, titleWins) {
  const removed = [];
  for (const [showId, entry] of Object.entries(awardsShows)) {
    const node = entry[ceremonyKey];
    if (!node || !node.winnerNames) continue;
    for (const [category, names] of Object.entries(node.winnerNames)) {
      const known = winnersByCategory.get(category);
      if (!known || !Array.isArray(names)) continue;
      const kept = names.filter((n) => !known.has(normalizeTitle(n)) || supported.has(`${showId}|${category}|${normalizeTitle(n)}`));
      if (kept.length === names.length) continue;
      if (kept.length > 0) {
        node.winnerNames[category] = kept;
      } else {
        delete node.winnerNames[category];
        if (!titleWins.has(`${showId}|${category}`)) {
          node.wins = (node.wins || []).filter((c) => c !== category);
        }
      }
      removed.push(`${showId}|${category}`);
    }
    if (Object.keys(node.winnerNames).length === 0) delete node.winnerNames;
  }
  return removed;
}

/** Titles that begin with a more famous show's name but are something else. */
const NOT_THE_NAMESAKE = new Set(['mamma-mia-the-party-off-west-end-2019']);

module.exports = {
  NOT_THE_NAMESAKE,
  winnerIsAlwaysShow, isPlausibleTransfer, honorsTheScript, isNewYorkCeremony, pairedShowIndex, marketFits, reconcileWinnerNames, MAX_TRANSFER_YEARS,
};
