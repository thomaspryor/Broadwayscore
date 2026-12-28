/**
 * Followable collections (BRO-9678): who is in each followable thing, and which
 * newly seen memberships are news. Pure: no I/O, plain values in and out.
 *
 *   tag:nyt-pick          shows the NYT named a Critic's Pick (mobile feed tag)
 *   tag:critical-gold     New York shows rated Critical Gold with GOLD_MIN_REVIEWS+ reviews
 *   tag:new-broadway      every Broadway show (news only while it has not opened)
 *   theater:<b-|ob-slug>  every show the app's theater screen lists for that house
 *   person:<cast-slug>    every show a performer has a credit on (the app's /cast slugs)
 *   critic:<slug>         a critic's newly published reviews (scripts/lib/follow-critics.js)
 *   site                  every New York show in the feed: not followable, it only
 *                         answers "has the site seen this show before?"
 *
 * buildFollowMembership runs in prebuild (scripts/generate-follow-membership.js)
 * over files the build already wrote. planFollowEvents runs daily in
 * scripts/write-follow-events.js against the follow_events table, whose unique
 * (key, show_id) is the diff, like show_events (scripts/lib/show-change-diff.js).
 * A new row with seeded=false is news the app sender may push; seeded=true is
 * recorded but never pushed.
 */

const { toDateMs } = require('./date-utils');

const SCHEMA_VERSION = 1;
const FOLLOW_KEY_RE = /^(tag|theater|person|critic):[a-z0-9-]{1,120}$/;

/** A key a person can follow (the user_follows CHECK in supabase/migrations/20261224_follow_critics.sql). */
function isFollowKey(k) {
  return typeof k === 'string' && FOLLOW_KEY_RE.test(k);
}

/** The mobile feed leaves `cat` off Broadway shows. */
const isNycCategory = cat => cat === undefined || cat === null || cat === 'broadway' || cat === 'off-broadway';

/** The site's top critic rating, as the mobile feed labels it (`cr.l`). */
const GOLD_LABEL = 'Critical Gold';
/**
 * Reviews a show needs before its rating counts as earned here. In the year to
 * Dec 2026, 76 New York shows carried the label but 45 of them on 4 reviews or
 * fewer; at 15 it is about a dozen a year, and the score has stopped moving.
 */
const GOLD_MIN_REVIEWS = 15;

/** Cast credit types from the people files: o opening, r replacement, c current. */
const CREDITS = new Set(['o', 'r', 'c']);
const CREDIT_RANK = { o: 3, r: 2, c: 2, '': 1 };

/**
 * @param {object} input
 * @param {Array<{id:string,t:string,st:string,cat?:string,tg?:string[],od?:string,ps?:string,cr?:{l?:string,rc?:number}}>} input.feedShows  mobile-shows.json `shows`
 * @param {Array<{slug:string,title:string,market?:string,rows:Array<[string]>}>} input.theaters  public/data/theaters/<key>.json files
 * @param {Record<string,{n:string,c:Array<{i:string,k?:string}>}>} input.people  every cast person, slug -> person
 * @param {string} [input.generatedAt]
 * @returns {{v:number,_ts:string,labels:Record<string,string>,shows:Record<string,{t:string,st:string,d?:string}>,members:Record<string,Array<string|[string,string]>>}}
 *   shows[id].d is the opening day (first preview for a running show with none).
 *   members[key] lists show ids; person entries are [showId, credit] when the credit type is known.
 */
function buildFollowMembership({ feedShows, theaters, people, generatedAt = new Date().toISOString() }) {
  const shows = {};
  for (const s of feedShows || []) {
    if (!s || typeof s.id !== 'string' || !isNycCategory(s.cat)) continue;
    const d = s.od || (s.st === 'open' ? s.ps : null);
    shows[s.id] = { t: String(s.t || s.id), st: String(s.st || ''), ...(d ? { d } : {}) };
  }
  const labels = {};
  const members = { site: Object.keys(shows).sort() };

  const nyt = (feedShows || []).filter(s => shows[s.id] && Array.isArray(s.tg) && s.tg.includes('nyt-pick')).map(s => s.id);
  members['tag:nyt-pick'] = [...new Set(nyt)].sort();
  labels['tag:nyt-pick'] = "NYT Critic's Pick";

  const inFeed = keep => (feedShows || []).filter(s => shows[s.id] && keep(s)).map(s => s.id);
  members['tag:critical-gold'] = [...new Set(inFeed(s => s.cr?.l === GOLD_LABEL && s.cr.rc >= GOLD_MIN_REVIEWS))].sort();
  labels['tag:critical-gold'] = 'Critical Gold';
  members['tag:new-broadway'] = [...new Set(inFeed(s => !s.cat || s.cat === 'broadway'))].sort();
  labels['tag:new-broadway'] = 'New Broadway shows';

  for (const th of theaters || []) {
    if (!th || !/^(b|ob)-/.test(th.slug || '') || (th.market && th.market !== 'nyc')) continue;
    const key = `theater:${th.slug}`;
    if (!isFollowKey(key)) continue;
    const ids = (th.rows || []).map(r => (Array.isArray(r) ? r[0] : null)).filter(id => typeof id === 'string' && shows[id]);
    if (ids.length === 0) continue;
    members[key] = [...new Set(ids)].sort();
    labels[key] = String(th.title || th.slug);
  }

  for (const [slug, p] of Object.entries(people || {})) {
    const key = `person:${slug}`;
    if (!isFollowKey(key) || !p || !Array.isArray(p.c)) continue;
    const byShow = new Map();
    for (const c of p.c) {
      if (!c || typeof c.i !== 'string' || !shows[c.i]) continue;
      const k = CREDITS.has(c.k) ? c.k : '';
      // One entry per show: opening beats replacement/current, which beat an unknown type.
      const prev = byShow.get(c.i);
      if (prev === undefined || CREDIT_RANK[k] > CREDIT_RANK[prev]) byShow.set(c.i, k);
    }
    if (byShow.size === 0) continue;
    members[key] = [...byShow.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, k]) => (k ? [id, k] : id));
    labels[key] = String(p.n || slug);
  }

  return { v: SCHEMA_VERSION, _ts: generatedAt, labels, shows, members };
}

/** Tags a show earns from reviews. A returning run carries the first run's reviews, so it can wear one it did not just earn. */
const HONOR_TAGS = new Set(['tag:nyt-pick', 'tag:critical-gold']);
/** Previews can run two months; a review older than this belongs to an earlier run. */
const OWN_REVIEW_DAYS = 60;

/**
 * What decides whether an honor is news, for each show that has one: the day its own New York
 * Times pick came out, and how many reviews it has of its own. A review carried over from an
 * earlier run, or published over OWN_REVIEW_DAYS before this run opened, is not its own.
 * Degenerates came back in Dec 2026 wearing the pick from its September run.
 *
 * @param {object} membership  buildFollowMembership output
 * @param {Array<{showId:string,outletId?:string,publishDate?:string|null,designation?:string|null,inheritedFromShowId?:string}>} reviews  data/reviews.json `reviews`
 * @returns {Record<string,{nyt?:string,own:number}>}
 */
function buildHonorFacts(membership, reviews) {
  const facts = {};
  for (const key of HONOR_TAGS) for (const id of membership.members[key] || []) facts[id] = { own: 0 };
  for (const r of reviews || []) {
    const f = r && facts[r.showId];
    if (!f || r.inheritedFromShowId) continue;
    const at = toDateMs(r.publishDate);
    if (at < Date.parse(membership.shows[r.showId]?.d) - OWN_REVIEW_DAYS * 86_400_000) continue;
    f.own++;
    if (r.outletId !== 'nytimes' || r.designation !== 'Critics_Pick' || Number.isNaN(at)) continue;
    const day = new Date(at).toISOString().slice(0, 10);
    if (!(f.nyt >= day)) f.nyt = day;
  }
  return facts;
}

/** Flattens members into rows: { key, showId, credit }. */
function membershipPairs(membership) {
  const out = [];
  for (const [key, list] of Object.entries((membership && membership.members) || {})) {
    for (const e of list || []) {
      const showId = Array.isArray(e) ? e[0] : e;
      const credit = Array.isArray(e) ? e[1] || null : null;
      if (typeof showId === 'string') out.push({ key, showId, credit });
    }
  }
  return out;
}

/** More alerting rows than this for one key in one run reads as a slug change or a backfill, not news. */
const MAX_ALERTS_PER_KEY = 5;
/** Several companies can announce a season on one day; the app bundles three or more into one push. */
const MAX_ALERTS_BY_KEY = { 'tag:new-broadway': 12 };
/** More alerting rows than this in one run reads as a data glitch. */
const MAX_ALERTS_PER_RUN = 300;
/** A fresh show getting its full cast list at once is normal; more than this is a backfill. */
const MAX_CAST_PER_FRESH_SHOW = 40;
/**
 * A show is "fresh" until this many days after it opened: that is when its NYT
 * review, theater and cast land. Counted from the opening day, never from when
 * our data first caught up, or an old change reads as today's news.
 */
const FRESH_DAYS = 30;
/** Statuses before opening night: news on these is always fresh. */
const PRE_OPENING = new Set(['announced', 'upcoming', 'previews']);
/**
 * Written as (site, BASELINE_SHOW) after every other first-run row. Until it exists
 * every run is a first run, so a first run that died midway (even inside its site
 * rows) seeds everything again instead of reading the past as news.
 */
const BASELINE_SHOW = '__baseline__';
/**
 * A tag added after launch gets its own marker, written last like the baseline, so a
 * first run that died midway (or found the tag empty) seeds again. nyt-pick launched
 * with the table: the baseline is its marker.
 */
const tagMarker = key => `${BASELINE_SHOW}:${key}`;
const LAUNCH_TAGS = new Set(['tag:nyt-pick']);
const isMarkerShow = showId => typeof showId === 'string' && showId.startsWith(BASELINE_SHOW);
/** Floors for a complete membership file; below them a build lost data. */
const MIN_SITE_SHOWS = 100;
const MIN_THEATERS = 50;
const MIN_PEOPLE = 1000;

/**
 * Checks a membership file looks complete before anything is diffed against it.
 * A partial file would make later recoveries read as news (old cast credits).
 *
 * @param {object} membership  buildFollowMembership output
 * @param {{existingSiteShows?: number}} [opts]  shows already recorded in follow_events
 * @returns {string|null}  why it is rejected, or null when it looks complete
 */
function validateMembership(membership, { existingSiteShows = 0 } = {}) {
  const members = membership?.members || {};
  const keys = Object.keys(members);
  const site = (members.site || []).length;
  const theaters = keys.filter(k => k.startsWith('theater:')).length;
  const people = keys.filter(k => k.startsWith('person:')).length;
  if (site < MIN_SITE_SHOWS) return `only ${site} shows listed (need ${MIN_SITE_SHOWS}+)`;
  if (theaters < MIN_THEATERS) return `only ${theaters} theaters listed (need ${MIN_THEATERS}+)`;
  if (people < MIN_PEOPLE) return `only ${people} performers listed (need ${MIN_PEOPLE}+)`;
  if (existingSiteShows > 0 && site < existingSiteShows / 2) {
    return `lists ${site} shows, under half of the ${existingSiteShows} already recorded`;
  }
  return null;
}

/**
 * Decides which newly seen (key, show) pairs are news.
 *
 * @param {object} input
 * @param {Iterable<string>} input.existingPairs  `${key}|${showId}` already in follow_events
 * @param {object} input.membership  buildFollowMembership output
 * @param {Map<string,string[]>} [input.oldIds]  show id -> ids it had before a rename (show-renames.js)
 * @param {number} [input.now]  ms, for the freshness window (default Date.now())
 * @returns {{rows:Array<{key:string,show_id:string,label:string|null,show_title:string|null,credit:string|null,seeded:boolean}>,
 *            alerting:number, firstRun:boolean, warnings:string[]}}
 *
 * Rules (a row that breaks none is news, seeded=false):
 * - First run (no baseline marker yet): everything seeded, so the past never reads as news.
 * - Only a fresh show is news, for every kind of follow: not opened yet, or opened under
 *   FRESH_DAYS ago. A running show with no known date is not fresh. So a pick tagged late,
 *   a venue correction, a renamed slug and a late-listed old show all stay quiet.
 * - A pair recorded under the show's old id is not news: the show was renamed, nothing happened.
 * - An honor must be newly earned (membership.honors, buildHonorFacts): a pick whose Times
 *   review came out over FRESH_DAYS ago, or a gold rating resting on an earlier run's
 *   reviews, is not news. While the show is fresh it is left unrecorded, so the honor can
 *   still alert once it is earned (or once missing facts are back).
 * - theater: only before opening, because the alert says "Just announced at".
 * - A tag with no marker yet is new to the app: seeded, like the first run (tagMarker).
 * - tag:new-broadway: only before opening, and only a show the site has never listed. One
 *   seen before (a corrected category) or renamed (its old id gone from the site) is not new.
 * - Someone joining a long-running show is NOT news: neither cast source (IBDB, Playbill)
 *   gives us a start date, and both lag. Eric Parra joined Buena Vista Social Club Oct 6
 *   2026 and first showed up here Dec 23 (BRO-9678). Needs a dated source to bring back.
 * - Brakes: a key gaining more than MAX_ALERTS_PER_KEY alerting rows (12 for new-broadway), a show gaining more
 *   than MAX_CAST_PER_FRESH_SHOW cast, or a run with more than MAX_ALERTS_PER_RUN, is
 *   recorded seeded with a warning.
 */
function planFollowEvents({ existingPairs, membership, oldIds = new Map(), now = Date.now() }) {
  const existing = existingPairs instanceof Set ? existingPairs : new Set(existingPairs || []);
  const firstRun = !existing.has(`site|${BASELINE_SHOW}`);
  const shows = membership.shows || {};
  const labels = membership.labels || {};
  const warnings = [];
  const cutoff = now - FRESH_DAYS * 24 * 60 * 60 * 1000;
  const fresh = ({ st, d }) => {
    if (st === 'closed') return false;
    return d ? Date.parse(d) >= cutoff : PRE_OPENING.has(st);
  };

  const tagStarted = key => LAUNCH_TAGS.has(key) || existing.has(`site|${tagMarker(key)}`);
  const siteSeen = new Set([...existing].filter(p => p.startsWith('site|')).map(p => p.slice('site|'.length)));
  const gone = [...siteSeen].filter(id => !shows[id] && !isMarkerShow(id));
  /** The same show under a corrected year: "x-2027" now, "x-2026" gone. A revival decades on is not. */
  const yearFixes = id => {
    const [, stem, year] = /^(.*)-(\d{4})$/.exec(id) || [];
    return !stem ? [] : gone.filter(old => { const m = /^(.*)-(\d{4})$/.exec(old); return !!m && m[1] === stem && Math.abs(m[2] - year) <= 2; });
  };
  /** Already recorded under an id this show had before a rename. */
  const recordedBefore = (key, id) => [...(oldIds.get(id) || []), ...yearFixes(id)].some(old => existing.has(`${key}|${old}`));
  const honors = membership.honors;
  const newlyEarned = (key, id) => {
    if (!HONOR_TAGS.has(key)) return true;
    const f = honors?.[id];
    return key === 'tag:nyt-pick' ? Date.parse(f?.nyt) >= cutoff : f?.own >= GOLD_MIN_REVIEWS;
  };
  if (!honors) warnings.push('follow-membership.json has no honor facts; new picks and gold ratings wait for the next run');
  /** Limits beyond freshness, by kind of follow. */
  const allowed = (key, showId, show) => {
    if (key.startsWith('tag:') && !tagStarted(key)) return false;
    if (key.startsWith('theater:')) return PRE_OPENING.has(show.st);
    if (key === 'tag:new-broadway') return PRE_OPENING.has(show.st) && !siteSeen.has(showId) && !recordedBefore('site', showId);
    return true;
  };

  const rows = [];
  for (const { key, showId, credit } of membershipPairs(membership)) {
    if (existing.has(`${key}|${showId}`)) continue;
    const show = shows[showId];
    const news = !firstRun && key !== 'site' && !!show && fresh(show) && allowed(key, showId, show) && !recordedBefore(key, showId);
    if (news && !newlyEarned(key, showId)) continue;
    rows.push({
      key,
      show_id: showId,
      label: labels[key] ?? null,
      show_title: show ? show.t : null,
      credit: credit || null,
      seeded: !news,
    });
  }
  if (firstRun) {
    rows.push({ key: 'site', show_id: BASELINE_SHOW, label: null, show_title: null, credit: null, seeded: true });
  }
  for (const key of Object.keys(membership.members || {})) {
    if (!key.startsWith('tag:') || tagStarted(key)) continue;
    rows.push({ key: 'site', show_id: tagMarker(key), label: null, show_title: null, credit: null, seeded: true });
  }

  const perKey = new Map();
  for (const r of rows) if (!r.seeded) perKey.set(r.key, (perKey.get(r.key) || 0) + 1);
  for (const [key, n] of perKey) {
    if (n <= (MAX_ALERTS_BY_KEY[key] ?? MAX_ALERTS_PER_KEY)) continue;
    warnings.push(`${key} gained ${n} shows in one run; recorded as seeded (slug change or backfill?)`);
    for (const r of rows) if (r.key === key) r.seeded = true;
  }
  const cast = new Map();
  for (const r of rows) {
    if (!r.seeded && r.key.startsWith('person:')) cast.set(r.show_id, (cast.get(r.show_id) || 0) + 1);
  }
  for (const [showId, n] of cast) {
    if (n <= MAX_CAST_PER_FRESH_SHOW) continue;
    warnings.push(`${showId} gained ${n} cast credits in one run; recorded as seeded (cast list backfill?)`);
    for (const r of rows) if (r.show_id === showId && r.key.startsWith('person:')) r.seeded = true;
  }
  let alerting = rows.filter(r => !r.seeded).length;
  if (alerting > MAX_ALERTS_PER_RUN) {
    warnings.push(`${alerting} follow events in one run is more than normal; all recorded as seeded so no alert goes out. Check the feed for a data glitch.`);
    for (const r of rows) r.seeded = true;
    alerting = 0;
  }
  return { rows, alerting, firstRun, warnings };
}

/** Performers suggested on the app's Follow page before anything is typed. */
const SUGGESTED_PEOPLE = 20;
/** A show opened this recently still counts as new for the suggestions. */
const SUGGEST_OPENED_DAYS = 90;

/**
 * The app Follow page's performers, from a finished membership set: `all` is every
 * followable performer (the /cast index lists only those with enough scored shows, so a
 * search over it misses stars like Rosamund Pike); `suggested` is who is in new shows.
 * Only an opening credit on a show not yet open, or open under SUGGEST_OPENED_DAYS, counts:
 * a long-running show's list still holds its original cast.
 *
 * @param {object} membership  buildFollowMembership output
 * @param {number} [now]  ms
 * @returns {{all:Array<[string,string,number]>, suggested:Array<[string,string,string]>}}
 *   all rows (performers in a running or coming show first) are [slug, name, New York shows], suggested rows [slug, name, show title]
 */
function buildFollowPeople(membership, now = Date.now()) {
  const { members, labels, shows } = membership;
  const all = [];
  const cands = [];
  for (const key of Object.keys(members)) {
    if (!key.startsWith('person:')) continue;
    const slug = key.slice('person:'.length);
    const list = members[key];
    // In something running or coming: first in a search, ahead of longer but finished careers.
    const active = list.some(e => (shows[Array.isArray(e) ? e[0] : e] || {}).st !== 'closed');
    all.push({ row: [slug, labels[key], list.length], active });
    const inNew = list
      .filter(e => Array.isArray(e) && e[1] === 'o' && isNewShow(shows[e[0]], now))
      .map(e => shows[e[0]].t);
    if (inNew.length) cands.push({ row: [slug, labels[key], inNew[0]], count: list.length });
  }
  const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  all.sort((a, b) => Number(b.active) - Number(a.active) || b.row[2] - a.row[2] || byName(a.row[1], b.row[1]));
  cands.sort((a, b) => b.count - a.count || byName(a.row[1], b.row[1]));
  return { all: all.map(x => x.row), suggested: cands.slice(0, SUGGESTED_PEOPLE).map(c => c.row) };
}

function isNewShow(show, now) {
  if (!show) return false;
  if (PRE_OPENING.has(show.st)) return true;
  const age = show.st === 'open' && show.d ? now - Date.parse(show.d) : NaN;
  return age <= SUGGEST_OPENED_DAYS * 86_400_000;
}

module.exports = {
  SCHEMA_VERSION,
  MAX_ALERTS_PER_KEY,
  MAX_ALERTS_PER_RUN,
  MAX_CAST_PER_FRESH_SHOW,
  FRESH_DAYS,
  GOLD_MIN_REVIEWS,
  MAX_ALERTS_BY_KEY,
  BASELINE_SHOW,
  isMarkerShow,
  isFollowKey,
  validateMembership,
  buildFollowMembership,
  buildHonorFacts,
  buildFollowPeople,
  membershipPairs,
  planFollowEvents,
};
