/**
 * Cast of a North American tour from its Tours To You page (BRO-10282).
 *
 * The weekly cast job never covered tours, and a tour has no theater or printed year for the web
 * search to check a page against. Every tour we list already carries its Tours To You page
 * (tourScheduleSlug), and that page prints the company as "NAME (Role)" under a CAST heading, one
 * tab per season. Read straight from the markup: no search, no model, nothing guessed.
 */
const cheerio = require('cheerio');
const { tidyKnownCast } = require('./cast-direct-sources');

const CAST_START_RE = /accurate listing of personnel/i;
const SEASON_RE = /^(20\d\d)\s*[-–]\s*(20\d\d)$/;
// People the page lists among the company who are not in the cast on a normal night.
const NOT_CAST_RE = /\b(understud(?:y|ies)|u\/s|swings?|stand-?by|covers?|director|choreograph\w*|supervisor|conductor|music(?:al)? director|manager|designer|producer|playwright|book|lyrics|composer|orchestrat\w*|arrange\w*|casting|keyboards?|drums?|guitar|bass|violin|cello|reeds|musician|dramaturg|author|director\w*)\b/i;
const PRONOUNS_RE = /\(\s*(?:s?he|they|any|ze)\b[^()]{0,30}\)|\((?:s?he|they) series\)/gi;
const EXTRA_DUTY_RE = /\s*(?:,|\/|&|\band\b|;)?\s*(?:assistant |asst\.? |co-)?(?:dance|fight|intimacy|acro|vocal|flying) captain\b.*$/i;

const tidy = (s) => String(s || '').normalize('NFC').replace(/\s+/g, ' ').trim();

/** Is this season label ("2026-2027") the one running, or the next one due, on `now`? */
function isCurrentSeason(label, now = new Date()) {
  const m = tidy(label).match(SEASON_RE);
  if (!m || Number(m[2]) !== Number(m[1]) + 1) return false;
  return now >= new Date(`${m[1]}-06-01T00:00:00Z`) && now < new Date(`${m[2]}-09-01T00:00:00Z`);
}

function cleanTourRole(raw) {
  let role = tidy(raw).replace(/^(?:as\s+|[‘'"“])/i, '')
    .replace(/\s*:?\s*\d{1,2}\/\d{1,2}\b.*$/, ''); // "Mary's Husband: 11/3/26 – 1/17/27"
  // "Ensemble, u/s Elphaba" is in the cast; "Swing, u/s Elphaba" or "Standby Scar" is not.
  role = role.replace(/\s*[,;/&]?\s*\b(?:u\/s|understud(?:y|ies)|covers?)\b.*$/i, '').replace(EXTRA_DUTY_RE, '').trim();
  if (!role || NOT_CAST_RE.test(role)) return null;
  return role;
}

/** [{name, role}] printed on the page for the season now running; [] when it prints none. */
function tourCastFromHtml(html, { now = new Date() } = {}) {
  const $ = cheerio.load(html || '');
  const firstSeason = $('.elementor-tab-title').map((_, e) => tidy($(e).text())).get().find((t) => SEASON_RE.test(t));
  if (!firstSeason || !isCurrentSeason(firstSeason, now)) return [];
  const marker = $('p').filter((_, p) => CAST_START_RE.test($(p).text())).first();
  if (!marker.length) return [];
  // The running season is the first tab; a past one sits inside a "2024-2025" fold.
  const fold = tidy(marker.closest('.elementor-toggle-item, .elementor-accordion-item').find('.elementor-tab-title').first().text());
  if (SEASON_RE.test(fold) && !isCurrentSeason(fold, now)) return [];

  const block = marker.closest('.elementor-tab-content');
  const out = [];
  const seen = new Set();
  let started = false;
  block.find('p, div, li').each((_, p) => {
    if (p === marker[0]) { started = true; return; }
    if (!started || $(p).find('p, div, li').length) return;
    const $p = $(p).clone();
    $p.find('strong, b').each((__, e) => { $(e).replaceWith(`«${$(e).text()}»`); });
    // Bold runs split mid-name are joined; "(she/her)" goes; "«NAME (Role)»" becomes "«NAME» (Role)".
    const text = tidy($p.text()).replace(/([^:\s])(\s*)»(\s*)«/g, '$1$2$3').replace(PRONOUNS_RE, '')
      .replace(/«([^«»()]+)(\([^()«»]+\))\s*»/g, '«$1» $2').replace(/«\s*»/g, '');
    const people = [...text.matchAll(/«([^«»]{3,60})»\s*\*?\s*\(([^()]{1,120})\)/g)]
      .map((m) => ({ at: m.index, name: tidy(m[1].replace(/\*/g, '')), role: cleanTourRole(m[2]) }));
    if (!people.length) return;
    // A biography opens with its own person; bold names further in belong to other shows.
    const list = /^«?(?:the )?(?:principal |full )?(?:cast|company)\b/i.test(text) || people.length > 2 && text.length / people.length < 90;
    for (const { at, name, role } of list ? people : people.filter((x) => x.at === 0)) {
      if (!role || !/^[\p{Lu}‘’'"“”]/u.test(name) || !/\s/.test(name) && name.length < 4 || /[:\d]/.test(name)) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(...tidyKnownCast([{ name, role }]));
    }
  });
  return out;
}

function tourCastUrl(show) {
  return show && show.category === 'tour' && show.tourScheduleSlug ? `https://tourstoyou.org/shows/${show.tourScheduleSlug}/` : null;
}

const fromTourPage = (file) => /^https:\/\/tourstoyou\.org\//.test((file && file.sourceUrl) || '');
const castOf = (file) => (file && [file.currentCast, file.openingNightCast].find((c) => Array.isArray(c) && c.length)) || [];

/**
 * Should the daily pass read this tour's page? Yes until the tour closes: a tour changes its company
 * every season, so a list we took from that page is read again; one typed by hand or found elsewhere is not.
 */
function tourCastDue(show, file) {
  if (!tourCastUrl(show) || !['open', 'previews', 'upcoming'].includes(show.status)) return false;
  if (/^manual/.test((file && file.source) || '')) return false;
  return !castOf(file).length || fromTourPage(file);
}

/** May the freshly read list replace what we have? Not when nothing moved, or when most of the names vanished. */
function tourCastChanged(file, cast) {
  const key = (list) => list.map((m) => `${m.name}|${m.role || ''}`).sort().join('\n');
  const had = castOf(file);
  if (!had.length) return cast.length > 0;
  return key(had) !== key(cast) && cast.length * 2 >= had.length;
}

const nameKey = (n) => tidy(n).normalize('NFD').replace(/[^\p{L} ]/gu, '').toLowerCase();
/**
 * Is this list really the Broadway (or another) company's? Search pages for a tour often show it.
 * True when most of the names also stand in one other production's cast file of the same title.
 */
function isOtherCompany(show, cast, shows, readCastFile) {
  if (show.category !== 'tour' || cast.length < 3) return false;
  const names = cast.map((m) => nameKey(m.name));
  const base = (t) => nameKey(String(t || '').split(/:\s/)[0]);
  return shows.some((s) => {
    if (s.id === show.id || s.category === 'tour' || base(s.title) !== base(show.title)) return false;
    const other = new Set([...castOf(readCastFile(s.id)), ...((readCastFile(s.id) || {}).openingNightCast || [])].map((m) => nameKey(m.name)));
    return names.filter((n) => other.has(n)).length * 2 > names.length;
  });
}

module.exports = {
  isOtherCompany,
  tourCastDue, tourCastChanged,  tourCastFromHtml, tourCastUrl, isCurrentSeason, cleanTourRole };
