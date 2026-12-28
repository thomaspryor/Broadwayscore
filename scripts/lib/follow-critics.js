/**
 * Followable critics (BRO-9678): which newly published reviews are news to someone who
 * follows the critic. Pure: no I/O, plain values in and out.
 *
 *   critic:<slug>   a critic's app profile slug (public/data/critics files)
 *
 * buildRecentReviews runs in prebuild (scripts/generate-follow-membership.js) and lists
 * every (critic, show) review published in the last LIST_DAYS as `reviews` in
 * follow-membership.json. planCriticEvents runs daily in scripts/write-follow-events.js
 * against follow_events, whose unique (key, show_id) is the diff, as for the other follows.
 *
 * Most reviews we add are OLD: in the 60 days to Dec 20 2026, 3,674 of 8,032 newly added
 * reviews were published over two weeks earlier or had no date. So the publish date
 * decides what is news, never the day we found it.
 */

const { BASELINE_SHOW } = require('./follow-membership');

const DAY_MS = 86_400_000;
/** Listed in the file: longer than ALERT_DAYS, so a review that aged out is recorded, not lost. */
const LIST_DAYS = 10;
/** Published longer ago than this is not news. Three quarters of new reviews reach us within 4 days. */
const ALERT_DAYS = 7;
/**
 * The show must not have opened longer ago than this when the review was published. A
 * "new" review of a long-running show is usually an interview or casting news dated today
 * (Oh, Mary! and Hadestown in London, Nov 2026).
 */
const SHOW_DAYS = 45;
const PRE_OPENING = new Set(['announced', 'upcoming', 'previews']);
/** One critic gaining more than this in a run reads as a merged profile or a backfill. */
const MAX_PER_CRITIC = 10;
/** About 60 a day is normal, and a run can catch up a few days. */
const MAX_PER_RUN = 300;
/** Written last on the first run, so critics start with nothing recorded as news. */
const CRITIC_MARKER = `${BASELINE_SHOW}:critic`;
const SLUG_RE = /^[a-z0-9-]{1,120}$/;
/** Bylines that are not one person. */
const NOT_A_PERSON = /^(unknown|anonymous|staff|staff (writer|reporter|critic)|guest (writer|critic|contributor)|editor(s|ial)?( staff| team)?|admin)$/i;

const dayOf = s => (/^\d{4}-\d{2}-\d{2}$/.test(s || '') ? Date.parse(s) : NaN);

/**
 * @param {object} input
 * @param {Record<string,{n:string,r:Array<[string|null,string,number|null,string|null,string|null]>}>} input.critics  slug -> app critic profile
 * @param {Array<{id:string,t:string,st:string,od?:string,ps?:string}>} input.feedShows  mobile-shows.json `shows`, every market
 * @param {number} [input.now]  ms
 * @returns {Array<[string,string,string,string,string,number|null,0|1]>}
 *   [critic slug, critic name, show id, show title, publish date, score, 1 when the show was new then]
 */
function buildRecentReviews({ critics, feedShows, now = Date.now() }) {
  const shows = new Map((feedShows || []).filter(s => s && typeof s.id === 'string').map(s => [s.id, s]));
  const out = [];
  for (const [slug, c] of Object.entries(critics || {})) {
    if (!SLUG_RE.test(slug) || !c || !Array.isArray(c.r) || !c.n || NOT_A_PERSON.test(String(c.n).trim())) continue;
    const seen = new Set();
    for (const [showId, , score, date] of c.r) {
      const at = dayOf(date);
      // No app page (a tour stop, a dropped show): an alert would have nothing to open.
      const show = shows.get(showId);
      if (!show || seen.has(showId) || !(at >= now - LIST_DAYS * DAY_MS) || at > now) continue;
      seen.add(showId);
      const opened = dayOf(show.od || show.ps);
      // Not open yet is always new: a long preview run must not count against it.
      const isNew = PRE_OPENING.has(show.st) || at - opened <= SHOW_DAYS * DAY_MS;
      out.push([slug, String(c.n), showId, String(show.t || showId), date, Number.isFinite(score) ? Math.round(score) : null, isNew ? 1 : 0]);
    }
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[2] < b[2] ? -1 : 1));
}

/**
 * Decides which listed reviews are news.
 *
 * @param {object} input
 * @param {Iterable<string>} input.existingPairs  `${key}|${showId}` already in follow_events
 * @param {ReturnType<typeof buildRecentReviews>} [input.reviews]  follow-membership.json `reviews`
 * @param {Map<string,string[]>} [input.oldIds]  show id -> ids it had before a rename (show-renames.js)
 * @param {number} [input.now]  ms
 * @returns {{rows:Array<{key:string,show_id:string,label:string|null,show_title:string|null,credit:null,score:number|null,seeded:boolean}>,
 *            alerting:number, firstRun:boolean, warnings:string[]}}
 */
function planCriticEvents({ existingPairs, reviews, oldIds = new Map(), now = Date.now() }) {
  const existing = existingPairs instanceof Set ? existingPairs : new Set(existingPairs || []);
  const firstRun = !existing.has(`site|${CRITIC_MARKER}`);
  const warnings = [];
  // An empty list is a failed critic step, not a quiet week: record nothing, not even the marker.
  if (!Array.isArray(reviews) || reviews.length === 0) {
    return { rows: [], alerting: 0, firstRun, warnings: ['no recent critic reviews in follow-membership.json; critic follows skipped this run'] };
  }
  const rows = [];
  for (const [slug, name, showId, title, date, score, isNew] of reviews) {
    const key = `critic:${slug}`;
    if (existing.has(`${key}|${showId}`)) continue;
    const renamed = (oldIds.get(showId) || []).some(old => existing.has(`${key}|${old}`));
    const news = !firstRun && !renamed && isNew === 1 && dayOf(date) >= now - ALERT_DAYS * DAY_MS;
    rows.push({ key, show_id: showId, label: name, show_title: title, credit: null, score, seeded: !news });
  }
  const perCritic = new Map();
  for (const r of rows) if (!r.seeded) perCritic.set(r.key, (perCritic.get(r.key) || 0) + 1);
  for (const [key, n] of perCritic) {
    if (n <= MAX_PER_CRITIC) continue;
    warnings.push(`${key} gained ${n} reviews in one run; recorded as seeded (merged profile or backfill?)`);
    for (const r of rows) if (r.key === key) r.seeded = true;
  }
  let alerting = rows.filter(r => !r.seeded).length;
  if (alerting > MAX_PER_RUN) {
    warnings.push(`${alerting} critic review events in one run is more than normal; all recorded as seeded so no alert goes out.`);
    for (const r of rows) r.seeded = true;
    alerting = 0;
  }
  if (firstRun) rows.push({ key: 'site', show_id: CRITIC_MARKER, label: null, show_title: null, credit: null, score: null, seeded: true });
  return { rows, alerting, firstRun, warnings };
}

/** A critic with nothing published in this long is not offered: following them would never do anything. */
const ACTIVE_DAYS = 365;
/** The critics index's own floor (CRITIC_INDEX_MIN_REVIEWS): fewer reads as a stray byline. */
const MIN_REVIEWS = 3;
/** Suggested: critics of the biggest outlets with the most New York reviews lately. */
const SUGGEST_DAYS = 60;
const SUGGEST_MIN = 3;
const SUGGESTED_CRITICS = 6;
const isNyc = s => !s.cat || s.cat === 'broadway' || s.cat === 'off-broadway';

/**
 * The app Follow page's critics.
 *
 * @param {object} input
 * @param {Record<string,{n:string,o?:Array<[string,string]>,c?:number,r:Array}>} input.critics  slug -> app critic profile (rows newest first)
 * @param {Array<{id:string,cat?:string}>} input.feedShows
 * @param {Record<string,number|null>} input.outletTiers  outlet id -> tier (1 = the biggest)
 * @param {number} [input.now]  ms
 * @returns {{all:Array<[string,string,string|null,number]>, suggested:Array<[string,string,string]>}}
 *   all rows are [slug, name, latest outlet, reviews], most reviews in the last year first
 */
function buildFollowCritics({ critics, feedShows, outletTiers = {}, now = Date.now() }) {
  const nyc = new Set((feedShows || []).filter(s => s && isNyc(s)).map(s => s.id));
  const all = [];
  const cands = [];
  for (const [slug, c] of Object.entries(critics || {})) {
    if (!SLUG_RE.test(slug) || !c || !Array.isArray(c.r) || !c.n || NOT_A_PERSON.test(String(c.n).trim())) continue;
    const total = typeof c.c === 'number' ? c.c : c.r.length;
    const dated = c.r.filter(r => dayOf(r[3]) <= now + DAY_MS);
    const year = dated.filter(r => dayOf(r[3]) >= now - ACTIVE_DAYS * DAY_MS);
    if (total < MIN_REVIEWS || year.length === 0) continue;
    // The outlet they write for now; the most-reviews one can be a paper they left.
    const latest = year.find(r => r[4]);
    const outlet = latest ? (c.o || []).find(([id]) => id === latest[4])?.[1] ?? null : null;
    all.push({ row: [slug, String(c.n), outlet, total], recent: year.length });
    const lately = year.filter(r => nyc.has(r[0]) && dayOf(r[3]) >= now - SUGGEST_DAYS * DAY_MS).length;
    if (outlet && outletTiers[latest[4]] === 1 && lately >= SUGGEST_MIN) cands.push({ row: [slug, String(c.n), outlet], lately });
  }
  const byName = (a, b) => (a.row[1] < b.row[1] ? -1 : a.row[1] > b.row[1] ? 1 : 0);
  all.sort((a, b) => b.recent - a.recent || byName(a, b));
  cands.sort((a, b) => b.lately - a.lately || byName(a, b));
  // One per outlet, so the list is not three people from one paper.
  const outlets = new Set();
  const suggested = cands.filter(c => !outlets.has(c.row[2]) && outlets.add(c.row[2])).slice(0, SUGGESTED_CRITICS);
  return { all: all.map(x => x.row), suggested: suggested.map(x => x.row) };
}

module.exports = { buildFollowCritics, LIST_DAYS, ALERT_DAYS, SHOW_DAYS, MAX_PER_CRITIC, MAX_PER_RUN, CRITIC_MARKER, buildRecentReviews, planCriticEvents };
