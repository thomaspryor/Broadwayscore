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
  + '|revue|adaptation|family show|solo show|new score|ensemble'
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
 * Broadway shows with an unrelated New York staging inside that window, and the last
 * award year that belongs to the other one. Found by listing all 23 shows holding
 * honors two or more years older than their run (BRO-10106).
 */
const OTHER_STAGING_UNTIL = new Map([
  ['the-glass-menagerie-2013', 2010], // Roundabout, Judith Ivey
  ['the-cripple-of-inishmaan-2014', 2009], // Atlantic / Druid
  ['the-iceman-cometh-2018', 2015], // Goodman at BAM, Nathan Lane
  ['merrily-we-roll-along-2023', 2019], // Fiasco at Roundabout
  ['for-colored-girls-who-have-considered-suicide-when-the-rainbow-is-enuf-2022', 2020], // Public, Leah C. Gardiner
  ['twelfth-night-2013', 2010], // Shakespeare in the Park
  ['a-dolls-house-part-2-2017', 2014], // Young Vic's A Doll's House at BAM
]);

/**
 * May an award given in `sourceYear` belong to a Broadway show of `tonySeason`
 * ("2025-26")? Off-Broadway honors come before the transfer, never long after it.
 */
function isPlausibleTransfer(sourceYear, tonySeason, showId) {
  if (LATE_TRANSFERS.has(showId)) return true;
  if (sourceYear && sourceYear <= OTHER_STAGING_UNTIL.get(showId)) return false;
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

/**
 * The openings one London ceremony honors, as [first, last] ISO dates, or null.
 * These awards go by calendar year, not by Broadway's May-to-April season. Matching
 * them on the season lost every show that opened on the wrong side of May: Stereophonic,
 * Punch and Evita (2025) had no page for their Evening Standard wins (BRO-10106).
 */
function londonEligibility(ceremonyKey, year) {
  switch (ceremonyKey) {
    // Held each November or December; the 2022 one covered the closed theatres too.
    case 'eveningStandard': return [year === 2022 ? '2020-03-01' : `${year - 1}-10-01`, `${year}-11-15`];
    // Held each spring for the year before; 2021's were not held.
    case 'whatsOnStage': return [year === 2022 ? '2020-01-01' : `${year - 2}-12-01`, `${year - 1}-12-31`];
    // Also each spring, but the source labels its rows by the year honored through
    // 2019 and by the year of the ceremony since.
    case 'criticsCircle': return year <= 2019 ? [`${year}-01-01`, `${year}-12-31`] : [`${year - 1}-01-01`, `${year}-01-31`];
    default: return null;
  }
}

/** London runs that moved, where the later page does not name the earlier one: later -> earlier. */
const LATER_RUN_OF = new Map([
  ['be-more-chill-west-end-2021', 'be-more-chill-off-west-end-2020'],
  ['the-last-five-years-southwark-playhouse-borough-off-west-end-2020', 'the-last-five-years-off-west-end-2020'],
  ['the-last-five-years-west-end-2021', 'the-last-five-years-off-west-end-2020'],
  ['macbeth-west-end-2024', 'macbeth-off-west-end-2023'],
  ['inter-alia-west-end-2026', 'inter-alia-west-end-2025'],
]);
/** Two stagings of a classic in one year: which one the ceremony named. */
const HONORED_STAGING = new Map([['whatsOnStage|2023|much ado about nothing', 'much-ado-about-nothing-west-end-2022']]);

const openedOn = (show) => show.openingDate || show.previewsStartDate || '';
const monthsAfter = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); };

/**
 * London pages one honor belongs to, the honored run first. Exact title, else one
 * that only adds a subtitle. A run that opened up to four months after the window
 * is the honored one moving in (Six, seen at the Arts in 2018, has a page from
 * January 2019). Later runs count too: linked pages, or any page of a new work,
 * which has only one staging in its first years.
 */
function londonCandidates(norm, ceremonyKey, year, londonShows, isNewWork = false) {
  const window = londonEligibility(ceremonyKey, year);
  if (!window || !norm) return [];
  const upTo = monthsAfter(window[1], 4);
  const near = londonShows.filter((s) => openedOn(s) >= window[0] && openedOn(s) <= upTo && !NOT_THE_NAMESAKE.has(s.id));
  let named = near.filter((s) => normalizeTitle(s.title) === norm);
  if (!named.length && norm.split(' ').length >= 2) {
    named = near.filter((s) => {
      const t = normalizeTitle(s.title);
      return t.startsWith(`${norm} `) || (t.includes(' ') && norm.startsWith(`${t} `));
    });
  }
  const honored = HONORED_STAGING.get(`${ceremonyKey}|${year}|${norm}`);
  named.sort((a, b) => (b.id === honored) - (a.id === honored) || openedOn(a).localeCompare(openedOn(b)));
  if (isNewWork || named.length === 0) return named;
  const out = [named[0]];
  // Each move is linked to the run before it, so follow the chain.
  for (const run of out) out.push(...londonShows.filter((s) => !out.includes(s) && isLaterRunOf(s, run.id)));
  return out;
}

const isLaterRunOf = (show, earlierId) => LATER_RUN_OF.get(show.id) === earlierId || (show.priorRuns || []).some((r) => r && r.id === earlierId);

/** Does this award go to new writing only? */
const isNewWorkCategory = (category) => /^best (?:new (?:play|musical|comedy)|play)$|promising playwright/i.test(category);

/**
 * Honors that went to another New York production of the same title in the same
 * season. id -> ceremony -> the categories that ARE this production's.
 */
const NAMESAKE_SAME_SEASON = {
  // LaChiusa's Broadway musical; the rest went to Andrew Lippa's, at Manhattan Theatre Club.
  'the-wild-party-2000': { dramadesk: ['Outstanding Actor in a Musical', 'Outstanding Actress in a Musical', 'Outstanding Featured Actress in a Musical'], lortel: [], obie: [] },
  // Shakespeare in the Park; the 2009 citation was for Theatre for a New Audience's.
  'hamlet-off-broadway-2008': { obie: [] },
};
function wentToNamesake(showId, ceremonyKey, category) {
  const own = NAMESAKE_SAME_SEASON[showId] && NAMESAKE_SAME_SEASON[showId][ceremonyKey];
  return Boolean(own) && !own.includes(category);
}

/** Were two productions of this title up for the same awards? Then a repeated title is not a co-nominee. */
const hasNamesakeInSeason = (showId, ceremonyKey) => Boolean(NAMESAKE_SAME_SEASON[showId] && NAMESAKE_SAME_SEASON[showId][ceremonyKey]);

/** Titles that begin with a more famous show's name but are something else. */
const NOT_THE_NAMESAKE = new Set(['mamma-mia-the-party-off-west-end-2019']);

module.exports = {
  wentToNamesake, hasNamesakeInSeason, londonEligibility, londonCandidates, isNewWorkCategory,
  NOT_THE_NAMESAKE,
  winnerIsAlwaysShow, isPlausibleTransfer, honorsTheScript, isNewYorkCeremony, pairedShowIndex, marketFits, reconcileWinnerNames, MAX_TRANSFER_YEARS,
};
