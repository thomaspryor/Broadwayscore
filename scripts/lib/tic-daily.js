'use strict';
const { toDateMs } = require('./date-utils');

/**
 * Daily pickup of new theatreinchicago.com productions (BRO-6518).
 *
 * Pure decision logic plus one orchestrator that takes its network calls as
 * arguments, so tests run without a scraper. scripts/tic-daily.js wires the real
 * fetchers. The staging rules themselves live in tic-stage.js (shared with the
 * backfill tooling); this file only decides which listed ids are worth looking
 * at today and what to remember between runs.
 */

const stage = require('./tic-stage');
const { applyAddShow } = require('./add-show-action');
const { getCity } = require('./tic-cities');
const { buildKnownWriters } = require('./show-title-normalize');
const { inheritedDateFromSibling, normTitle } = require('./show-date-integrity');

// Chicago and DC ids live in separate numbering spaces: match the city's own host only.
const idRe = (city) => new RegExp(`${city.host.replace(/\./g, '\\.')}/[^/]+/(\\d+)/`);

// A rejection that more reviews or a later date can undo. Everything else is final.
const RETRY_REASONS = new Set(['no-publish-date', 'date-collision']);
const UNDER_N = /^under-\d+-outlets$/;
// Bump when a filter rule loosens, so rejections made by the older rule are looked at once more (BRO-8454:
// "Comedy"/"Performance Art" used to drop scripted plays), and add the loosened rule's reason to REOPEN_SINCE
// at the new version. Only the listed reasons re-open, each once.
const RULES_VERSION = 3;
// [reason prefix, version whose rule change made older verdicts stale]
const REOPEN_SINCE = [
  ['type:', 2],
  // BRO-8454 added Atwater Village, Venice, Topanga, Tysons and Lorton.
  ['outside-metro', 2],
  // BRO-8450/8488: findDuplicate became market- then house-aware; older `duplicate:` verdicts
  // (the Paramount Christmas Carol) were final and had to be cleared from the seen files by hand.
  ['duplicate:', 3],
];
const reopened = (s) => REOPEN_SINCE.some(([p, v]) => String(s.reason).startsWith(p) && (s.rv || 1) < v);

function ticIdOf(show, city = getCity('chicago')) {
  const re = idRe(city);
  for (const u of show.evidenceUrls || []) {
    const m = re.exec(u);
    if (m) return Number(m[1]);
  }
  return null;
}

/**
 * Productions the live listing no longer shows but we still want evaluated (BRO-8454 backfill: past runs
 * the pickup missed). Merged behind the live rows; a retry or final `seen` entry settles each as usual.
 */
function withBackfill(listing, ids) {
  const have = new Set(listing.map((r) => r.id));
  return [...listing, ...[...new Set(ids || [])].filter((id) => !have.has(id)).map((id) => ({ id, reviewCount: 99, backfill: true }))];
}

/** The newest show row (by openingDate) carrying each theatre listing id: a remount adds a second row with the same id. */
function latestRowByTicId(shows, city = getCity('chicago')) {
  const by = new Map();
  for (const x of shows) {
    const id = ticIdOf(x, city);
    if (!id) continue;
    const cur = by.get(id);
    if (!cur || String(x.openingDate || '') > String(cur.openingDate || '')) by.set(id, x);
  }
  return by;
}

/** Listing rows still worth evaluating: not on the site yet, not finally rejected, enough reviews listed. */
function pickCandidates(listing, shows, seen, city = getCity('chicago')) {
  const have = new Set(shows.map((x) => ticIdOf(x, city)).filter(Boolean));
  const open = listing.filter((row) => {
    if (have.has(row.id)) return false;
    const s = seen[row.id];
    // 'added' but absent from shows.json: the core-data push failed, so look again.
    if (s && !s.retry && s.reason !== 'added' && !reopened(s) && !grewAfterAnnual(s, row)) return false;
    return row.reviewCount >= (city.minOutlets || stage.MIN_REVIEWS);
  });
  // Never-seen ids first so a backlog of retries cannot starve new productions.
  return [...open.filter((r) => !seen[r.id]), ...open.filter((r) => seen[r.id])];
}

// BRO-8454: an annual-return page (last season's reviews, next season's closing date) was set aside as
// before-since. Look again once the listing credits more reviews, which means the new season's arrived.
function grewAfterAnnual(s, row) { return !!(s && s.annual && row.reviewCount > (s.listed || 0)); }

function isRetry(reason) {
  const r = String(reason).split(':')[0];
  return RETRY_REASONS.has(r) || UNDER_N.test(r);
}

/**
 * Evaluate one production. `io` supplies { page(id), detail(page), dates(page) }.
 * Returns { status:'accepted', show, reviews } or { status:'rejected', reason, retry }.
 */
async function evaluate(row, ctx, io) {
  const city = ctx.city || getCity('chicago');
  const page = await io.page(row.id);
  const pre = stage.prefilter(page, city);
  if (!pre.ok) return { status: 'rejected', reason: pre.reason, retry: isRetry(pre.reason) };
  const detail = await io.detail(page);
  const df = stage.detailFilter(detail, page, city);
  if (!df.ok) return { status: 'rejected', reason: df.reason, retry: false };
  const dates = await io.dates(page);
  if (!dates) return { status: 'rejected', reason: 'no-publish-date', retry: true };
  const show = stage.buildShowEntry({ page, detail, dates, discoveredAt: ctx.today, city, knownWriters: ctx.knownWriters });
  // Short-history launch (BRO-6771): opened before the cutoff and no longer running.
  if (city.since && show.openingDate < city.since && show.status !== 'open') {
    const annual = stage.isAnnualReturn(dates.openingDate, (detail && detail.closingDate) || page.closingDate);
    return { status: 'rejected', reason: 'before-since', retry: false, ...(annual ? { annual: true } : {}) };
  }
  const dupe = stage.findDuplicate(show, ctx.shows, city);
  if (dupe) return { status: 'rejected', reason: `duplicate:${dupe.id}`, retry: false };
  stage.dedupeId(show, page, new Set(ctx.shows.map((x) => x.id)));
  // The listed critic rides along (BRO-6518): some outlets' pages carry only a site-wide author.
  return { status: 'accepted', show, reviews: stage.linkedReviews(page).map((r) => ({ url: r.url, critic: r.critic || null })) };
}

/**
 * Shows already on the site that the listing now credits with more reviews than we last
 * saw listed. Every city (BRO-8454: Chicago, minOutlets 3, never topped up, so a show added
 * with 7 links stayed at 7 while the site listed 20). `seen[id].listed` is the listing's own
 * count when we last looked; links we could follow are fewer than the count when some reviews
 * carry no link, so comparing against `reviews` would re-top-up every day.
 * Rows go oldest-look first so a big backlog drains evenly under the daily cap.
 */
function pickTopups(listing, shows, seen, city = getCity('chicago')) {
  const have = latestRowByTicId(shows, city);
  const lastSeen = (r) => { const s = seen[r.id]; return s ? (s.listed ?? s.reviews ?? 0) : 0; };
  return listing
    .filter((row) => !row.backfill && have.has(row.id) && lastSeen(row) < row.reviewCount)
    .sort((a, b) => String((seen[a.id] || {}).on || '').localeCompare(String((seen[b.id] || {}).on || '')));
}

const DAY = 86400000;
// A listing id is reused for each season's remount; reviews of the new run start this long after the row's opening.
const REMOUNT_GAP_DAYS = 240;
const REMOUNT_RECHECK_DAYS = 45;
// BRO-9615: a look that found the new season not ready yet (too few reviews, unreadable dates) comes back
// soon. A December run is over long before 45 days pass.
const REMOUNT_RETRY_DAYS = 3;
// A new season shows as a break in the reviews; a long run's late reviews trickle in without one.
const SEASON_BREAK_DAYS = 180;
const dayDiff = (a, b) => (Date.parse(a) - Date.parse(b)) / DAY;

/**
 * Existing rows whose listing may now describe a later season (BRO-8454). TIC keeps one id per title:
 * pickCandidates skips known ids, so an annual remount (A Christmas Carol, It's a Wonderful Life) stayed
 * one row with the old opening date and a new closing date. A row is worth a look when it opened long ago
 * and has not been looked at for REMOUNT_RECHECK_DAYS. Oldest look first.
 */
function pickRemountChecks(listing, shows, seen, today, city = getCity('chicago')) {
  const have = latestRowByTicId(shows, city);
  return listing.filter((row) => {
    const sh = have.get(row.id);
    if (!sh || !Number.isFinite(Date.parse(sh.openingDate || ''))) return false;
    if (dayDiff(today, sh.openingDate) < REMOUNT_GAP_DAYS) return false;
    const s = seen[row.id] || {};
    const wait = s.remountRetry ? REMOUNT_RETRY_DAYS : REMOUNT_RECHECK_DAYS;
    return !s.remountCheckedOn || dayDiff(today, s.remountCheckedOn) >= wait;
  }).sort((a, b) => (!!(seen[b.id] || {}).remountRetry - !!(seen[a.id] || {}).remountRetry)
    || String((seen[a.id] || {}).remountCheckedOn || '').localeCompare(String((seen[b.id] || {}).remountCheckedOn || '')));
}

/**
 * Pure decision: is the listing now a later season of `row`? The listing's earliest sampled review is
 * published at least REMOUNT_GAP_DAYS after the row opened, and the run is still on or ahead.
 */
function isRemount({ row, dates, closingDate, today }) {
  if (!row || !dates || !dates.openingDate || !closingDate) return false;
  if (closingDate < today) return false;
  return dayDiff(dates.openingDate, row.openingDate) >= REMOUNT_GAP_DAYS;
}

/**
 * The URLs that belong to the season `row` records: its reviews, minus those of a later season (published
 * REMOUNT_GAP_DAYS or more after it opened AND following a SEASON_BREAK_DAYS silence). BRO-9615: a top-up can
 * file next season's links under the old row before the remount check looks, and counting those as "already
 * known" made the remount look like the old run forever.
 */
function priorSeasonUrls(reviews, row) {
  const mine = (reviews || []).filter((r) => r && r.url && r.showId === row.id)
    .map((r) => ({ url: r.url, t: toDateMs(r.publishDate) }));
  let last = Date.parse(row.openingDate);
  let cut = Infinity;
  for (const t of mine.map((r) => r.t).filter(Number.isFinite).sort((a, b) => a - b)) {
    if ((t - last) / DAY >= SEASON_BREAK_DAYS && (t - Date.parse(row.openingDate)) / DAY >= REMOUNT_GAP_DAYS) { cut = t; break; }
    last = Math.max(last, t);
  }
  return new Set(mine.filter((r) => !(r.t >= cut)).map((r) => r.url));
}

/**
 * Run the day. Mutates `shows` (the parsed shows.json array) with accepted entries.
 * Returns { added:[{id, urls:[{url, critic}]}], seen } where `seen` is the updated memory.
 */
async function runDaily({ listing, shows, seen, today, io, max = 15, log = () => {}, city = getCity('chicago') }) {
  const next = { ...seen };
  const added = [];
  const topups = [];
  // Independent writer credits already in the corpus: the byline oracle (BRO-8054).
  const knownWriters = buildKnownWriters(shows);
  const byTic = latestRowByTicId(shows, city);
  const remounted = new Set();
  for (const row of pickRemountChecks(listing, shows, seen, today, city).slice(0, Math.min(5, max))) {
    try {
      const prior = byTic.get(row.id);
      const page = await io.page(row.id);
      const pre = stage.prefilter(page, city);
      const stamp = { ...(next[row.id] || { reason: 'added', retry: false }), remountCheckedOn: today };
      delete stamp.remountRetry;
      const soon = { ...stamp, remountRetry: true };
      const running = !!page.closingDate && page.closingDate >= today;
      if (!pre.ok || !running) { next[row.id] = !pre.ok && running && isRetry(pre.reason) ? soon : stamp; continue; }
      const dates = await io.dates(page);
      // The sampled publish dates are a few links out of many; a normal long run with one late review would pass.
      // So also require that the page's links are new: almost none of them were ever ingested for the prior row.
      const prevUrls = io.knownUrls ? io.knownUrls(prior) : null;
      const links = stage.linkedReviews(page);
      const overlap = prevUrls ? links.filter((r) => prevUrls.has(r.url)).length : links.length;
      // Unreadable dates on new links: try again soon. On known links it is the same run, so wait the full cooldown.
      if (!dates) { next[row.id] = prevUrls && overlap <= links.length * 0.25 ? soon : stamp; continue; }
      // Dates say new season but the links look known (e.g. an undated review filed early): look again soon.
      if (!prevUrls || overlap > links.length * 0.25) {
        next[row.id] = prevUrls && isRemount({ row: prior, dates, closingDate: page.closingDate, today }) ? soon : stamp;
        continue;
      }
      if (!isRemount({ row: prior, dates, closingDate: page.closingDate, today })) { next[row.id] = stamp; continue; }
      const detail = await io.detail(page);
      const df = stage.detailFilter(detail, page, city);
      if (!df.ok) { next[row.id] = df.reason === 'no-detail' ? soon : stamp; continue; }
      const show = stage.buildShowEntry({ page, detail, dates, discoveredAt: today, city, knownWriters });
      stage.dedupeId(show, page, new Set(shows.map((x) => x.id)));
      const applied = applyAddShow(shows, { type: 'add-show', show, distinctFrom: [prior.id] }, { synopsisSource: 'listing' });
      if (!applied.ok) { log(`id ${row.id}: remount add-show refused (${applied.error || applied.reason})`); next[row.id] = stamp; continue; }
      // The earlier season is over: its closing date was overwritten with this season's "Thru". The clamp is
      // applied by saveAddedShows only once the new row is on disk, so a refused save never closes a show without its successor.
      const clampPrior = (!prior.closingDate || prior.closingDate >= show.openingDate)
        ? { id: prior.id, closingDate: new Date(Date.parse(show.openingDate) - DAY).toISOString().slice(0, 10) } : null;
      const reviews = stage.linkedReviews(page).map((r) => ({ url: r.url, critic: r.critic || null }));
      next[row.id] = { ...stamp, id: show.id, reviews: reviews.length, listed: row.reviewCount, on: today };
      added.push({ id: show.id, urls: reviews, remountOf: prior.id, clampPrior });
      remounted.add(row.id);
      log(`remount ${show.id} (season of ${prior.id}, ${reviews.length} reviews)`);
    } catch (e) {
      log(`id ${row.id}: remount ERROR ${e.message}`);
    }
  }
  for (const row of pickTopups(listing, shows, seen, city).filter((r) => !remounted.has(r.id)).slice(0, max)) {
    try {
      const links = stage.linkedReviews(await io.page(row.id)).map((r) => ({ url: r.url, critic: r.critic || null }));
      const id = byTic.get(row.id).id;
      next[row.id] = { ...(next[row.id] || { reason: 'added', retry: false }), on: today, id, reviews: links.length, listed: row.reviewCount };
      if (links.length) topups.push({ id, urls: links });
      log(`top-up ${id} (${links.length} reviews linked, ${row.reviewCount} listed)`);
    } catch (e) {
      log(`id ${row.id}: top-up ERROR ${e.message}`);
    }
  }
  // Remounts first: they take the same daily budget as new ids, but only a few per day.
  for (const row of pickCandidates(listing, shows, seen, city).slice(0, max)) {
    let res;
    try {
      res = await evaluate(row, { shows, today, city, knownWriters }, io);
    } catch (e) {
      log(`id ${row.id}: ERROR ${e.message}`);
      continue; // not remembered: tomorrow retries
    }
    if (res.status === 'rejected') {
      next[row.id] = { reason: res.reason, retry: res.retry, on: today, rv: RULES_VERSION, ...(res.annual ? { annual: true, listed: row.backfill ? 0 : row.reviewCount } : {}) };
      continue;
    }
    const applied = applyAddShow(shows, { type: 'add-show', show: res.show }, { synopsisSource: 'listing' });
    if (!applied.ok) {
      next[row.id] = { reason: `add-show:${applied.error || applied.reason || 'refused'}`, retry: false, on: today, rv: RULES_VERSION };
      log(`id ${row.id}: add-show refused (${next[row.id].reason})`);
      continue;
    }
    next[row.id] = { reason: 'added', id: res.show.id, retry: false, on: today, reviews: res.reviews.length, listed: row.backfill ? 0 : row.reviewCount, rv: RULES_VERSION };
    added.push({ id: res.show.id, urls: res.reviews });
    log(`added ${res.show.id} (${res.reviews.length} reviews)`);
  }
  return { added, topups, seen: next };
}

/**
 * Dispatch the ingest queue under the ingest-urls cap (BRO-8454). The old loop stopped at the first
 * deferral, and Chicago's step ran before DC's and LA's, so with 4 runs allowed in flight the last city
 * starved (18 LA shows waited up to 12 days). Now: when the cap says no, wait for a slot (ingest runs
 * finish in minutes) up to `maxWaitMs`, then defer the rest. A failed dispatch is kept for tomorrow.
 * @returns {{left:object[], dispatched:object[]}}
 */
async function drainIngestQueue({ queue, check, dispatchOne, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxWaitMs = 8 * 60000, pollMs = 60000, log = () => {} }) {
  const left = [];
  const dispatched = [];
  let waited = 0;
  for (let i = 0; i < queue.length; i++) {
    const a = queue[i];
    let cap = check();
    while (!cap.ok && waited < maxWaitMs) {
      log(`waiting for an ingest slot: ${cap.reason}`);
      await sleep(pollMs);
      waited += pollMs;
      cap = check();
    }
    if (!cap.ok) { log(`deferred: ${cap.reason}`); left.push(...queue.slice(i)); break; }
    try {
      dispatchOne(a);
      dispatched.push(a);
      log(`ingest dispatched for ${a.id}`);
    } catch (e) {
      log(`::warning::ingest dispatch failed for ${a.id}: ${e.message}`);
      left.push(a);
    }
  }
  return { left, dispatched };
}

/**
 * Save the rows runDaily just added to doc.shows (BRO-8054). The write guard can refuse a save
 * (a new row duplicates an existing one) or fail for a transient reason (lock timeout, I/O).
 * A refused batch must not drop its good rows, and a transient failure must not be remembered
 * as a final refusal. So: try the batch; on failure take the rows out and save them one at a
 * time. A row refused as a duplicate is recorded final (retry:false); any other failure forgets
 * the seen entry so the next run picks the listing up again.
 * @param {{shows: object[]}} doc  the loaded shows document; the added rows are already in doc.shows
 * @param {{id: string}[]} added   runDaily's `added`
 * @param {{save: (doc: object) => void, nextSeen: object, today: string, log?: (msg: string) => void}} ctx
 * @returns {{id: string}[]} the entries that reached disk
 */
function saveAddedShows(doc, added, { save, nextSeen, today, log = () => {} }) {
  const attempt = () => { try { save(doc); return null; } catch (e) { return e; } };
  // A remount's prior-season clamp rides with its new row: applied for the attempt, undone if the attempt fails.
  const clamp = (as) => {
    const undo = [];
    for (const a of as) {
      const c = a.clampPrior;
      const row = c && doc.shows.find((s) => s && s.id === c.id);
      if (!row) continue;
      undo.push([row, { closingDate: row.closingDate, closingDateSource: row.closingDateSource, status: row.status }]);
      row.closingDate = c.closingDate; row.closingDateSource = 'tic-remount-clamp'; row.status = 'closed';
    }
    return () => { for (const [row, o] of undo) for (const k of Object.keys(o)) { if (o[k] === undefined) delete row[k]; else row[k] = o[k]; } };
  };
  // BRO-8450: validate-data hard-errors on a new row whose openingDate equals a same-title
  // sibling's, and the workflow then rolls back the WHOLE pickup, so one bad row kept the other
  // six out for days. Drop such a row here with a retry verdict: retries sort behind never-seen
  // ids (pickCandidates), so a row that keeps colliding cannot starve new productions.
  const collides = (a) => {
    const row = doc.shows.find((s) => s && s.id === a.id);
    if (!row) return null;
    const t = normTitle(row.title);
    // One sibling at a time: the helper returns its first hit, which may be a previews-only match
    // (a warning) ahead of the openingDate match validate-data errors on.
    for (const sib of doc.shows) {
      if (!sib || sib === row || normTitle(sib.title) !== t) continue;
      const hit = inheritedDateFromSibling(row, [sib]);
      if (hit && hit.field === 'openingDate') return { row, sib: hit.siblingId };
    }
    return null;
  };
  const kept = [];
  const dropped = new Set();
  for (const a of added) {
    const c = collides(a);
    if (!c) { kept.push(a); continue; }
    doc.shows.splice(doc.shows.indexOf(c.row), 1);
    dropped.add(a.id);
    for (const k of Object.keys(nextSeen)) {
      if (!nextSeen[k] || nextSeen[k].id !== a.id) continue;
      if (a.remountOf) { nextSeen[k] = { ...nextSeen[k], id: a.remountOf, remountCheckedOn: undefined }; continue; } // keep the prior row's listed/reviews
      if (nextSeen[k].reason !== 'added') continue;
      nextSeen[k] = { reason: `date-collision:${c.sib}`, retry: true, on: today };
    }
    log(`id ${a.id}: not added, openingDate equals same-title sibling (${c.sib}); validate-data would roll back the whole pickup, will retry`);
  }
  // A later candidate judged a duplicate of a row dropped here points at a row that never landed:
  // forget that verdict so the next run judges it again.
  if (dropped.size) {
    for (const k of Object.keys(nextSeen)) {
      const m = /^duplicate:(.+)$/.exec(String((nextSeen[k] || {}).reason || ''));
      if (m && dropped.has(m[1])) delete nextSeen[k];
    }
  }
  added = kept;
  if (!added.length) return added;
  let revert = clamp(added);
  if (!attempt()) return added;
  revert();
  const rows = added.map((a) => [a, doc.shows.find((s) => s && s.id === a.id)]).filter(([, r]) => r);
  for (const [, row] of rows) doc.shows.splice(doc.shows.indexOf(row), 1);
  const landed = [];
  for (const [a, row] of rows) {
    doc.shows.push(row);
    revert = clamp([a]);
    const err = attempt();
    if (!err) { landed.push(a); continue; }
    revert();
    doc.shows.splice(doc.shows.indexOf(row), 1);
    const why = String(err.message).split('\n')[0].slice(0, 200);
    const permanent = /duplicate/i.test(String(err.message));
    for (const k of Object.keys(nextSeen)) {
      if (!nextSeen[k] || nextSeen[k].id !== a.id) continue;
      if (a.remountOf) { nextSeen[k] = { ...nextSeen[k], id: a.remountOf, remountCheckedOn: undefined }; continue; } // keep the prior row's listed/reviews
      if (nextSeen[k].reason !== 'added') continue;
      if (permanent) nextSeen[k] = { reason: `write-refused:${why}`, retry: false, on: today };
      else delete nextSeen[k];
    }
    log(`id ${a.id}: shows write ${permanent ? 'refused' : 'failed, will retry'} (${why})`);
  }
  return landed;
}

// BRO-9410: rows staged before tic-stage kept the listing description have no About text.
// Each run fills a few from their own listing page; a listing with nothing usable is not
// asked again for SYNOPSIS_RETRY_DAYS. The tried dates live in the seen file under this key.
const SYNOPSIS_TRIED_KEY = '_synopsisTried';
const SYNOPSIS_RETRY_DAYS = 60;

/**
 * Rows of this city's site with no synopsis, running shows first, then newest. Only the newest row
 * per listing id: a remount shares the id and the listing now describes the latest season.
 */
function pickSynopsisBackfill(shows, tried = {}, today, city = getCity('chicago'), max = 40, skip = new Set()) {
  const fresh = (d) => d && (Date.parse(today) - Date.parse(d)) / 86400000 < SYNOPSIS_RETRY_DAYS;
  const rank = (s) => (s.status === 'open' || s.status === 'previews' ? 0 : 1);
  const latest = new Set(latestRowByTicId(shows, city).values());
  return shows
    .filter((s) => s && latest.has(s) && s.category === 'regional' && !String(s.synopsis || '').trim() && !fresh(tried[s.id]) && !skip.has(s.id))
    .sort((a, b) => rank(a) - rank(b) || String(b.openingDate || '').localeCompare(String(a.openingDate || '')))
    .slice(0, max);
}

/** The listing page is this row's production: its title matches the row's title or a title it was listed under. */
function listingMatchesShow(detail, show) {
  const t = normTitle(detail && detail.title);
  if (!t) return false;
  return [show.title, show.titleNormalizedFrom, ...(show.akaTitles || [])].some((x) => x && normTitle(x) === t);
}

/**
 * Fetches each picked row's listing page (io.detail({id, slug})) and returns the gated descriptions
 * as { fills: [{id, text}], attempted: [ids] }. Mutates nothing: the caller writes the fills onto a
 * fresh copy of shows.json under the write lock, and stamps `attempted` only once that save landed.
 * Stops early at `deadline` (ms epoch) so a slow scraper cannot eat the run's time budget.
 */
async function backfillSynopses({ shows, tried, today, io, city = getCity('chicago'), max = 40, skip, deadline = Infinity, log = () => {} }) {
  const fills = [];
  const attempted = [];
  for (const show of pickSynopsisBackfill(shows, tried, today, city, max, skip)) {
    if (Date.now() > deadline) { log('synopsis backfill: time budget used, the rest wait for the next run'); break; }
    const id = ticIdOf(show, city);
    const m = new RegExp(`${city.host.replace(/\./g, '\\.')}/([^/]+)/${id}/`).exec((show.evidenceUrls || []).join(' '));
    attempted.push(show.id);
    let detail = null;
    try { detail = await io.detail({ id, slug: m ? m[1] : 'show' }); } catch (e) { log(`synopsis ${show.id}: fetch failed (${e.message})`); continue; }
    if (!listingMatchesShow(detail, show)) { log(`synopsis ${show.id}: listing title "${detail && detail.title}" is not this show`); continue; }
    const text = stage.listingSynopsis(show, detail);
    if (!text) { log(`synopsis ${show.id}: listing has no usable description`); continue; }
    fills.push({ id: show.id, text });
  }
  return { fills, attempted };
}

/** Writes fills onto rows that still have no synopsis (a concurrent writer may have filled one). Returns ids written. */
function applySynopsisFills(shows, fills) {
  const { setSynopsis } = require('./synopsis-source');
  const byId = new Map(shows.filter(Boolean).map((s) => [s.id, s]));
  const done = [];
  for (const f of fills) {
    const row = byId.get(f.id);
    if (!row || String(row.synopsis || '').trim()) continue;
    setSynopsis(row, f.text, 'listing');
    if (row.synopsis) done.push(f.id); // refused when already found to be another show's text
  }
  return done;
}

module.exports = { pickSynopsisBackfill, backfillSynopses, applySynopsisFills, listingMatchesShow, SYNOPSIS_TRIED_KEY, withBackfill, saveAddedShows, ticIdOf, latestRowByTicId, pickCandidates, pickTopups, pickRemountChecks, isRemount, priorSeasonUrls, drainIngestQueue, RULES_VERSION, REMOUNT_GAP_DAYS, isRetry, evaluate, runDaily, RETRY_REASONS };
