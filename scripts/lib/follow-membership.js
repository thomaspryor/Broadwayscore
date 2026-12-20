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
      // One entry per show; an opening credit wins over a later replacement row.
      if (!byShow.has(c.i) || k === 'o') byShow.set(c.i, k);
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

/**
 * Decides which newly seen (key, show) pairs are news.
 *
 * @param {object} input
 * @param {Iterable<string>} input.existingPairs  `${key}|${showId}` already in follow_events
 * @param {object} input.membership  buildFollowMembership output
 * @returns {{rows:Array<{key:string,show_id:string,label:string|null,show_title:string|null,credit:string|null,seeded:boolean}>,
 *            alerting:number, firstRun:boolean, warnings:string[]}}
 *
 * Rules (a row that breaks none is news, seeded=false):
 * - First run (no site rows yet): everything seeded, so the past never reads as news.
 * - Closed shows are never news.
 * - theater: only a show the site has never seen before (the `site` key), so a venue
 *   correction on an existing show stays quiet.
 * - person: a show new to the site, or a replacement/current credit on a show already
 *   running ("joins"). A late-added opening credit on an old show stays quiet, and so
 *   does a renamed slug (its shows are not new to the site and its credits are mostly 'o').
 * - tag:nyt-pick: any not-closed show newly tagged.
 * - Brakes: a key gaining more than MAX_ALERTS_PER_KEY alerting rows, a running show gaining
 *   more than MAX_JOINS_PER_SHOW "joins" rows, or a run with more
 *   than MAX_ALERTS_PER_RUN, is recorded seeded with a warning.
 */
function planFollowEvents({ existingPairs, membership }) {
  const existing = existingPairs instanceof Set ? existingPairs : new Set(existingPairs || []);
  const seenShows = new Set();
  for (const p of existing) {
    if (p.startsWith('site|')) seenShows.add(p.slice(5));
  }
  // The site rows are written last (write-follow-events.js), so a first run that died
  // midway still counts as the first run and seeds the rest.
  const firstRun = seenShows.size === 0;
  const shows = membership.shows || {};
  const labels = membership.labels || {};
  const warnings = [];

  const rows = [];
  for (const { key, showId, credit } of membershipPairs(membership)) {
    if (existing.has(`${key}|${showId}`)) continue;
    const show = shows[showId];
    let news = !firstRun && key !== 'site' && !!show && show.st !== 'closed';
    if (news && key.startsWith('theater:')) news = !seenShows.has(showId);
    if (news && key.startsWith('person:')) news = !seenShows.has(showId) || credit === 'r' || credit === 'c';
    rows.push({
      key,
      show_id: showId,
      label: labels[key] ?? null,
      show_title: show ? show.t : null,
      credit: credit || null,
      seeded: !news,
    });
  }

  const perKey = new Map();
  for (const r of rows) if (!r.seeded) perKey.set(r.key, (perKey.get(r.key) || 0) + 1);
  for (const [key, n] of perKey) {
    if (n <= MAX_ALERTS_PER_KEY) continue;
    warnings.push(`${key} gained ${n} shows in one run; recorded as seeded (slug change or backfill?)`);
    for (const r of rows) if (r.key === key) r.seeded = true;
  }
  const joins = new Map();
  for (const r of rows) {
    if (!r.seeded && r.key.startsWith('person:') && seenShows.has(r.show_id)) joins.set(r.show_id, (joins.get(r.show_id) || 0) + 1);
  }
  for (const [showId, n] of joins) {
    if (n <= MAX_JOINS_PER_SHOW) continue;
    warnings.push(`${showId} gained ${n} cast credits in one run; recorded as seeded (cast list backfill?)`);
    for (const r of rows) if (r.show_id === showId && r.key.startsWith('person:') && seenShows.has(r.show_id)) r.seeded = true;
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
  isFollowKey,
  buildFollowMembership,
  membershipPairs,
  planFollowEvents,
};
