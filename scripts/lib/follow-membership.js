/**
 * Followable collections (BRO-9678): who is in each followable thing, and which
 * newly seen memberships are news. Pure: no I/O, plain values in and out.
 *
 *   tag:nyt-pick          shows the NYT named a Critic's Pick (mobile feed tag)
 *   theater:<b-|ob-slug>  every show the app's theater screen lists for that house
 *   person:<cast-slug>    every show a performer has a credit on (the app's /cast slugs)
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

const SCHEMA_VERSION = 1;
const FOLLOW_KEY_RE = /^(tag|theater|person):[a-z0-9-]{1,120}$/;

/** A key a person can follow (the user_follows CHECK in supabase/migrations/20261220_follows.sql). */
function isFollowKey(k) {
  return typeof k === 'string' && FOLLOW_KEY_RE.test(k);
}

/** The mobile feed leaves `cat` off Broadway shows. */
const isNycCategory = cat => cat === undefined || cat === null || cat === 'broadway' || cat === 'off-broadway';

/** Cast credit types from the people files: o opening, r replacement, c current. */
const CREDITS = new Set(['o', 'r', 'c']);
const CREDIT_RANK = { o: 3, r: 2, c: 2, '': 1 };

/**
 * @param {object} input
 * @param {Array<{id:string,t:string,st:string,cat?:string,tg?:string[]}>} input.feedShows  mobile-shows.json `shows`
 * @param {Array<{slug:string,title:string,market?:string,rows:Array<[string]>}>} input.theaters  public/data/theaters/<key>.json files
 * @param {Record<string,{n:string,c:Array<{i:string,k?:string}>}>} input.people  every cast person, slug -> person
 * @param {string} [input.generatedAt]
 * @returns {{v:number,_ts:string,labels:Record<string,string>,shows:Record<string,{t:string,st:string}>,members:Record<string,Array<string|[string,string]>>}}
 *   members[key] lists show ids; person entries are [showId, credit] when the credit type is known.
 */
function buildFollowMembership({ feedShows, theaters, people, generatedAt = new Date().toISOString() }) {
  const shows = {};
  for (const s of feedShows || []) {
    if (!s || typeof s.id !== 'string' || !isNycCategory(s.cat)) continue;
    shows[s.id] = { t: String(s.t || s.id), st: String(s.st || '') };
  }
  const labels = {};
  const members = { site: Object.keys(shows).sort() };

  const nyt = (feedShows || []).filter(s => shows[s.id] && Array.isArray(s.tg) && s.tg.includes('nyt-pick')).map(s => s.id);
  members['tag:nyt-pick'] = [...new Set(nyt)].sort();
  labels['tag:nyt-pick'] = "NYT Critic's Pick";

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
/** More "joins" rows than this for one running show in one run reads as a cast-list backfill. */
const MAX_JOINS_PER_SHOW = 8;
/** More alerting rows than this in one run reads as a data glitch. */
const MAX_ALERTS_PER_RUN = 300;
/** A not-yet-opened or newly listed show getting its full cast list at once is normal; more than this is a backfill. */
const MAX_CAST_PER_FRESH_SHOW = 40;
/**
 * A show stays "fresh" this long after the site first lists it: its theater and cast
 * usually arrive days or weeks after the title, and those are the announcements
 * followers want.
 */
const FRESH_DAYS = 60;
/** Statuses before opening night: cast and venue news on these is always fresh. */
const PRE_OPENING = new Set(['announced', 'upcoming', 'previews']);
/**
 * Written as (site, BASELINE_SHOW) after every other first-run row. Until it exists
 * every run is a first run, so a first run that died midway (even inside its site
 * rows) seeds everything again instead of reading the past as news.
 */
const BASELINE_SHOW = '__baseline__';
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
 * @param {Map<string,number>} [input.siteSeenAt]  showId -> when its site row was recorded (ms)
 * @param {number} [input.now]  ms, for the freshness window (default Date.now())
 * @returns {{rows:Array<{key:string,show_id:string,label:string|null,show_title:string|null,credit:string|null,seeded:boolean}>,
 *            alerting:number, firstRun:boolean, warnings:string[]}}
 *
 * Rules (a row that breaks none is news, seeded=false):
 * - First run (no baseline marker yet): everything seeded, so the past never reads as news.
 * - Closed shows are never news.
 * - A show is fresh when the site has not listed it before, first listed it under
 *   FRESH_DAYS ago, or it has not opened yet.
 * - theater: only a fresh show, so a venue correction on a long-running show stays quiet.
 * - person: a fresh show, or a replacement/current credit on any running show ("joins").
 *   A late-added opening credit on an old show stays quiet, and so does a renamed slug
 *   (its shows are old and its credits are mostly 'o').
 * - tag:nyt-pick: any not-closed show newly tagged.
 * - Brakes: a key gaining more than MAX_ALERTS_PER_KEY alerting rows, a stale show gaining
 *   more than MAX_JOINS_PER_SHOW joins, a fresh show more than MAX_CAST_PER_FRESH_SHOW cast,
 *   or a run with more than MAX_ALERTS_PER_RUN, is recorded seeded with a warning.
 */
function planFollowEvents({ existingPairs, membership, siteSeenAt = new Map(), now = Date.now() }) {
  const existing = existingPairs instanceof Set ? existingPairs : new Set(existingPairs || []);
  const seenShows = new Set();
  for (const p of existing) {
    if (p.startsWith('site|') && p !== `site|${BASELINE_SHOW}`) seenShows.add(p.slice(5));
  }
  const firstRun = !existing.has(`site|${BASELINE_SHOW}`);
  const shows = membership.shows || {};
  const labels = membership.labels || {};
  const warnings = [];
  const freshMs = FRESH_DAYS * 24 * 60 * 60 * 1000;
  const fresh = (showId) => {
    if (!seenShows.has(showId)) return true;
    if (PRE_OPENING.has(shows[showId]?.st)) return true;
    const at = siteSeenAt.get(showId);
    return typeof at === 'number' && now - at <= freshMs;
  };

  const rows = [];
  for (const { key, showId, credit } of membershipPairs(membership)) {
    if (existing.has(`${key}|${showId}`)) continue;
    const show = shows[showId];
    let news = !firstRun && key !== 'site' && !!show && show.st !== 'closed';
    if (news && key.startsWith('theater:')) news = fresh(showId);
    if (news && key.startsWith('person:')) news = fresh(showId) || credit === 'r' || credit === 'c';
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

  const perKey = new Map();
  for (const r of rows) if (!r.seeded) perKey.set(r.key, (perKey.get(r.key) || 0) + 1);
  for (const [key, n] of perKey) {
    if (n <= MAX_ALERTS_PER_KEY) continue;
    warnings.push(`${key} gained ${n} shows in one run; recorded as seeded (slug change or backfill?)`);
    for (const r of rows) if (r.key === key) r.seeded = true;
  }
  const cast = new Map();
  for (const r of rows) {
    if (!r.seeded && r.key.startsWith('person:')) cast.set(r.show_id, (cast.get(r.show_id) || 0) + 1);
  }
  for (const [showId, n] of cast) {
    const cap = fresh(showId) ? MAX_CAST_PER_FRESH_SHOW : MAX_JOINS_PER_SHOW;
    if (n <= cap) continue;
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

module.exports = {
  SCHEMA_VERSION,
  MAX_ALERTS_PER_KEY,
  MAX_ALERTS_PER_RUN,
  MAX_JOINS_PER_SHOW,
  MAX_CAST_PER_FRESH_SHOW,
  FRESH_DAYS,
  BASELINE_SHOW,
  isFollowKey,
  validateMembership,
  buildFollowMembership,
  membershipPairs,
  planFollowEvents,
};
