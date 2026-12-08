'use strict';
/**
 * Opening-night lane publish path (BRO-4785, epic BRO-4210 phase 3; design:
 * docs/opening-night-autonomy-review-2026-09-28.md section 6).
 *
 * After scoring: merge the show's rows into reviews.json BY KEY, regenerate only this show's public JSON, ship an
 * explicit deploy, then poll the cache-busted live JSON until each review's URL is there. Each step logs its ledger
 * event (rebuilt, deployed, verified-live), so time-to-live is measured from what a reader could actually see.
 *
 * Everything that touches the outside world is a PORT passed in (reviews file, data push, regenerate, deploy, live
 * fetch). That keeps the orchestration testable with a local static server (the rehearsal) and lets CI inject the
 * real ones. Nothing here deploys or pushes on its own.
 *
 * Merge-by-key, never a whole-file rewrite from a stale snapshot: the reviews port re-reads the file right before it
 * writes and retries if the bytes changed in between, so a concurrent writer's rows for other shows survive.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const ledger = require('./ledger');
const { canonicalUrl } = require('./discovery');
const { keyOf, urlKeyOf, resolveConflict } = require('../merge-reviews-json');
const { isLaneReview, calendarDateIn } = require('./trust-model');
const { criticFileSlug } = require('../syndication-pairs');
const { presentPrimaryOf } = require('./lane-copy-guard');

const DEFAULT_POLL_MS = 15 * 1000;
// BRO-7232: the live site build takes 14-23 min on a normal night, so the "not live" page waits past it (30 min). The
// ledger's 20 min acceptance bar (ledger.js DEFAULT_MAX_MS) is unchanged and still reports a slow batch on its own.
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Merge incoming rows for ONE show into a reviews.json document. Pure. Rows of every other show are returned
 * untouched (same objects, same order). A same-identity row is resolved with the shared merge rules (a manual
 * correction beats a pipeline row; otherwise the richer content tier wins; a tie takes the incoming row).
 * Every row must be a well-formed lane review (provenance + aggregator stamp, for this show), carry a score, and have a
 * URL that canonicalises: rows the generator would drop or verification could never see are refused up front.
 * @returns {{doc, added, replaced, kept, applied}} applied = the rows that actually landed (added or replaced)
 */
function mergeShowRows(doc, showId, incoming, { openingDate, remove, takedown, show } = {}) {
  if (!showId) throw new Error('publish: showId is required');
  const laneContext = openingDate == null ? {} : { ...show, openingDate };
  const base = doc && typeof doc === 'object' ? doc : {};
  const reviews = Array.isArray(base.reviews) ? base.reviews.slice() : [];
  let added = 0; let replaced = 0; let kept = 0;
  const applied = [];
  const refusedCopies = []; // BRO-8679: incoming rows refused because their original is already in this show's rows
  // BRO-7238 part 1: a syndicated copy the lane published in an earlier pass whose original has now scored. Only the
  // lane's own rows for this show are removed (a row the regular pipeline wrote is never touched), matched on the
  // rebuild's critic key + outlet, and before the adds so the keys below are built from what remains.
  const removed = [];
  if (Array.isArray(remove) && remove.length) {
    // An entry names its original (primaryOutletId): the copy only comes down when that original was applied in THIS
    // merge, so a kept/rejected original never leaves the site with neither review.
    const landed = new Set((incoming || []).map((r) => `${criticFileSlug(r.criticName)}|${r.outletId}`));
    const gone = new Set(remove.filter((x) => !x.primaryOutletId || landed.has(`${criticFileSlug(x.criticName)}|${x.primaryOutletId}`))
      .map((x) => `${criticFileSlug(x.criticName)}|${x.outletId}`));
    for (let i = reviews.length - 1; i >= 0; i--) {
      const r = reviews[i];
      if (!r || r.showId !== showId || !r.criticName || !gone.has(`${criticFileSlug(r.criticName)}|${r.outletId}`) || !isLaneReview(r, laneContext)) continue;
      removed.push(r); reviews.splice(i, 1);
    }
  }
  // BRO-7958: a take-down names the review by URL (a wrong show / wrong production / non-review the lane published, or the
  // old byline row a rename replaces), not by critic + outlet. Only the lane's own rows for this show come down. Before
  // the adds, so a rename's new row (same URL, new critic) lands in the same merge and never meets the old one.
  const takedownRemoved = []; // canonical URLs actually removed
  if (Array.isArray(takedown) && takedown.length) {
    const urls = new Set(takedown.map((x) => canonicalUrl(x && x.url)).filter(Boolean));
    for (let i = reviews.length - 1; i >= 0; i--) {
      const r = reviews[i];
      if (!r || r.showId !== showId || !isLaneReview(r, laneContext) || !urls.has(canonicalUrl(r.url))) continue;
      removed.push(r); takedownRemoved.push(canonicalUrl(r.url)); reviews.splice(i, 1);
    }
  }
  const byPrimary = new Map();
  const byUrl = new Map();
  reviews.forEach((r, i) => {
    if (!r || r.showId !== showId) return;
    const k = keyOf(r); if (k && !byPrimary.has(k)) byPrimary.set(k, i);
    const u = urlKeyOf(r); if (u && !byUrl.has(u)) byUrl.set(u, i);
  });
  for (const row of incoming || []) {
    if (!row || row.showId !== showId) throw new Error(`publish: row for "${row && row.showId}" in a "${showId}" publish`);
    if (!isLaneReview(row, laneContext)) throw new Error(`publish: row for ${row.url} is not a lane review (missing provenance or aggregator stamp)`);
    if (row.assignedScore == null) throw new Error(`publish: row for ${row.url} has no score; the public JSON would drop it`);
    if (!canonicalUrl(row.url)) throw new Error(`publish: row URL "${row.url}" has no canonical form; it could never be verified live`);
    // BRO-8679: the write-time invariant. A syndicated copy never lands while its original is among the merged show rows
    // (the rows that remain after the removals above, plus this batch's other rows), whatever order the batches ran in.
    // The lane took the Chicago Tribune copy down at 04:51Z on Dec 2 and a later batch put the same row back at 05:12Z.
    const present = presentPrimaryOf(row, [...reviews, ...incoming.filter((x) => x && x !== row && x.showId === showId)], { show });
    if (present) { refusedCopies.push({ row, primary: present }); continue; }
    const k = keyOf(row); const u = urlKeyOf(row);
    const at = byPrimary.has(k) ? byPrimary.get(k) : (u && byUrl.has(u) ? byUrl.get(u) : -1);
    if (at < 0) {
      reviews.push(row); added++; applied.push(row);
      const i = reviews.length - 1;
      if (k) byPrimary.set(k, i); if (u) byUrl.set(u, i);
    } else if (resolveConflict(row, reviews[at]) === 'ours') { // incoming first, so a same-tier rescore takes the incoming row
      reviews[at] = row; replaced++; applied.push(row);
    } else kept++;
  }
  return { doc: { ...base, reviews }, added, replaced, kept, applied, removed, takedownRemoved, refusedCopies };
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * Reviews port over a file: read, apply fn(doc), re-check the bytes, write atomically. If another writer changed the
 * file between our read and our write, start over from the fresh bytes instead of overwriting them.
 * `beforeWrite` is a test seam for simulating that concurrent writer.
 */
function createReviewsFilePort(file, { attempts = 5, beforeWrite = null, beforeRename = null } = {}) {
  // data/reviews.json is a symlink into the private data checkout: write through to the real file, never replace the link.
  const real = fs.realpathSync(file);
  return {
    async updateReviews(fn) {
      for (let i = 0; i < attempts; i++) {
        const raw = fs.readFileSync(real);
        const out = fn(JSON.parse(raw.toString('utf8')));
        if (beforeWrite) beforeWrite(i);
        // Write the temp file FIRST (it is the slow step on a 19 MB file), then compare bytes, then rename: the unguarded
        // window is one rename wide. Same 2-space layout as the rebuild writes, so the private repo diff stays row-sized.
        const tmp = `${real}.lane-${process.pid}-${Date.now()}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(out.doc, null, 2)}\n`);
        if (beforeRename) beforeRename(i);
        if (sha(fs.readFileSync(real)) !== sha(raw)) { fs.rmSync(tmp, { force: true }); continue; } // someone else wrote: redo on their version
        fs.renameSync(tmp, real);
        return out;
      }
      throw new Error(`publish: ${real} kept changing under us (${attempts} attempts); nothing was written`);
    },
  };
}

/**
 * @param {object} args
 *   show, night, rows [{key, row}] (key = the discovery canonical URL; row = the reviews.json record),
 *   ledgerDir, ports {updateReviews(fn), pushData?(), isLeased?(showId), regenShow(showId, landedUrls) -> {missing?},
 *   deploy(), fetchLiveShow(showId)}, now?(), sleep?(ms), pollMs, timeoutMs, withdrawn?(reviewKey): true once a later
 *   batch takes that row down (it is then no longer awaited and is reported in `withdrawn`)
 *   onDataPushed?(): called once the merged data is pushed (dry run: once merged), before regen and deploy
 *   onDeployed?(): called once the deploy is dispatched, before the live wait (BRO-8669: the runner frees the batch's
 *   publish slot here, so a ~12-minute live wait no longer holds the next scored wave off the site)
 * @returns {{merge, verified, missing, dropped, withdrawn, timedOut, ms}}
 */
/**
 * BRO-7884: rows reach reviews.json without the rebuild's date normaliser, so a page's full timestamp
 * ("2026-11-20T03:00:00.000Z") went out as-is and the iOS app showed "Invalid Date" (the site showed Nov 20 for a
 * Nov 19 press night). The published copy carries the calendar day in the show's market time zone. Returns the same
 * object when nothing changes; never mutates, so the lane's own row keeps the instant for later checks.
 */
function toCalendarDay(row, timeZone) {
  if (!row || typeof row.publishDate !== 'string' || /^\d{4}-\d{2}-\d{2}$/.test(row.publishDate)) return row;
  // A zoneless timestamp has no instant to convert: keep its written day.
  const day = calendarDateIn(row.publishDate, timeZone || undefined)
    || (/^\d{4}-\d{2}-\d{2}T/.test(row.publishDate) ? row.publishDate.slice(0, 10) : null);
  return day ? { ...row, publishDate: day } : row;
}

async function publishLaneReviews({ show, night, rows, ledgerDir, ports, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = DEFAULT_POLL_MS, timeoutMs = DEFAULT_TIMEOUT_MS, openingDate, dryRun = false, remove, takedown = [], timeZone, withdrawn, onDataPushed, onDeployed, showRecord } = {}) {
  if (!show || !night || !ledgerDir || !ports) throw new Error('publish: show, night, ledgerDir and ports are required');
  const takedowns = Array.isArray(takedown) ? takedown.filter((x) => x && canonicalUrl(x.url)) : [];
  if (!Array.isArray(rows)) rows = [];
  // BRO-7958: a removal-only publish (no rows) is a real publish: the take-down itself has to merge, push, deploy and be
  // seen gone. Without takedowns an empty batch has nothing to do.
  if (!rows.length && !takedowns.length) return { merge: { added: 0, replaced: 0, kept: 0 }, verified: [], missing: [], dropped: [], gone: [], stillLive: [], notRemoved: [], timedOut: false, ms: 0 };
  for (const p of ['updateReviews', 'regenShow', 'deploy', 'fetchLiveShow']) if (typeof ports[p] !== 'function') throw new Error(`publish: port "${p}" is required`);
  // A real publish must push the data and must be for a show the lane holds the lease on (a full rebuild only carries
  // over leased shows, so an unleased publish would be dropped by the next rebuild). Dry-run (rehearsal) skips both.
  if (!dryRun) {
    if (typeof ports.pushData !== 'function') throw new Error('publish: port "pushData" is required unless dryRun is true');
    if (typeof ports.isLeased !== 'function') throw new Error('publish: port "isLeased" is required unless dryRun is true');
    if (!(await ports.isLeased(show))) throw new Error(`publish: ${show} is not leased to the lane; refusing to publish`);
  }
  const t0 = now();
  const log = (key, stage, meta) => ledger.appendEvent(ledgerDir, { show, night, reviewKey: key, stage, at: now(), ...(meta ? { meta } : {}) });

  const original = new Map(); // published copy -> the lane's row (merge.applied holds the copies)
  const copyOf = new Map(); // lane row -> the copy that is published (calendar-day date)
  const toPublish = rows.map((r) => { const c = toCalendarDay(r.row, timeZone); original.set(c, r.row); copyOf.set(r.row, c); return c; });
  const merge = await ports.updateReviews((doc) => mergeShowRows(doc, show, toPublish, { openingDate, remove, takedown: takedowns, show: showRecord }));
  const landed = new Set((merge.applied || []).map((x) => original.get(x) || x));
  // BRO-8679: rows the merge refused because their original is present; neither landed nor kept, so the runner holds them against it.
  const refusedRows = new Map((merge.refusedCopies || []).map((x) => [original.get(x.row) || x.row, x.primary]));
  const refused = rows.filter((r) => refusedRows.has(r.row)).map((r) => ({ key: r.key, primary: refusedRows.get(r.row) }));
  if (ports.pushData) {
    const pushed = await ports.pushData();
    if (pushed && pushed.ok === false) throw new Error(`publish: pushing core data failed: ${String(pushed.stderr || '').slice(0, 200)}`);
  }
  // BRO-8657: the merge (and any removal it carried) is now in the pushed data; a failure after this point does not undo it.
  if (typeof onDataPushed === 'function') onDataPushed();
  // A port may report landed URLs the generator left out of the show JSON (e.g. its critic dedup uses a different key
  // than the merge). Those rows can never go live, so they are reported as dropped, not awaited and not retried; one bad
  // row must not hold back the rest of the batch.
  const regen = await ports.regenShow(show, rows.filter((r) => landed.has(r.row)).map((r) => r.row.url));
  const notRegenerated = new Set(((regen && regen.missing) || []).map(canonicalUrl));
  const dropped = [];
  for (const r of rows) {
    if (!landed.has(r.row) || !notRegenerated.has(canonicalUrl(r.row.url))) continue;
    landed.delete(r.row); dropped.push(r.key);
  }
  for (const r of rows) if (landed.has(r.row)) log(r.key, 'rebuilt');
  // A take-down that really removed a row (verifyAbsent) is awaited gone; one that matched no lane row is reported, not awaited.
  const removedNow = new Set((merge.takedownRemoved || []).map(canonicalUrl));
  // Absence is always verified against the live site, whoever removed the row: a retry after a push that landed but a regen
  // that threw finds nothing to remove and must still see the URL gone before it is called done.
  const absentWanted = takedowns.filter((x) => x.verifyAbsent !== false);
  const notRemoved = absentWanted.filter((x) => !removedNow.has(canonicalUrl(x.url))).map((x) => x.key); // informational: this merge had no lane row for it
  // BRO-9013: a re-published score (rescored, like wantScore below) rides along, so the store watchdog checks the new
  // score, not only the URL. A first publish is checked by its row alone: the rebuild may still settle its score.
  const expectedScores = Object.fromEntries(rows.filter((r) => landed.has(r.row) && r.rescored === true && Number.isFinite(r.row.assignedScore)).map((r) => [r.row.url, r.row.assignedScore]));
  await ports.deploy({ show, night, expectedUrls: rows.filter((r) => landed.has(r.row)).map((r) => r.row.url), expectedScores, ...(absentWanted.length ? { absentUrls: absentWanted.map((x) => x.url) } : {}) }); // real ports dispatch the press-night deploy without blocking; see deploy-port.js
  for (const r of rows) if (landed.has(r.row)) log(r.key, 'deployed');
  if (typeof onDeployed === 'function') { try { onDeployed(); } catch { /* slot bookkeeping must not fail a pushed batch */ } }

  // Only rows that actually landed are awaited: a row the merge kept out (a manual correction won) will never show up.
  const pending = new Map(rows.filter((r) => landed.has(r.row)).map((r) => [canonicalUrl(r.row.url), r.key]));
  // BRO-7283: a row re-published because its score moved (the comparative settle) is already live under its URL, so the
  // URL alone would verify it before the new score deployed. It is verified once the live entry carries the new score.
  const wantScore = new Map(rows.filter((r) => landed.has(r.row) && r.rescored === true && Number.isFinite(r.row.assignedScore)).map((r) => [canonicalUrl(r.row.url), r.row.assignedScore]));
  // BRO-7958: a corrected field is verified when the live entry carries the new value, not when the URL shows up (it
  // already did). rv keys: cn = critic, d = date, q = pull quote (generate-mobile-show-details).
  const LIVE_KEY = { criticName: ['cn', (c) => c.criticName], publishDate: ['d', (c) => c.publishDate], llmPullQuote: ['q', (c) => c.pullQuote] };
  const wantField = new Map(); // canonical url -> [[liveKey, value]]
  for (const r of rows) {
    if (!landed.has(r.row) || !Array.isArray(r.verifyFields)) continue;
    const c = copyOf.get(r.row) || r.row;
    const wants = r.verifyFields.filter((f) => LIVE_KEY[f]).map((f) => [LIVE_KEY[f][0], LIVE_KEY[f][1](c)]).filter(([, v]) => typeof v === 'string' && v);
    if (wants.length) wantField.set(canonicalUrl(r.row.url), wants);
  }
  const pendingGone = new Map(absentWanted.map((x) => [canonicalUrl(x.url), x.key]));
  // BRO-8909 stage 3: with the store refresh on, a new review is usually served by the show-refresh store minutes before
  // the deploy. Observed, never awaited: store-live is stamped when the store-served page carries the URL; verified-live
  // (the deploy) stays the bar this loop waits for. A rescored or corrected row is already on the page under its URL, so
  // only new URLs are watched.
  const storePending = typeof ports.fetchStoreLive === 'function'
    ? new Map([...pending].filter(([url]) => !wantScore.has(url) && !wantField.has(url))) : new Map();
  const storeLive = [];
  const gone = [];
  const verified = [];
  const withdrawnKeys = [];
  let timedOut = false;
  for (;;) {
    let live = null;
    try { live = await ports.fetchLiveShow(show); } catch { live = null; } // a failed poll is a missed poll, not a failure
    const liveUrls = new Set(((live && live.rv) || []).map((x) => canonicalUrl(x && x.u)).filter(Boolean));
    const liveScore = new Map(((live && live.rv) || []).map((x) => [canonicalUrl(x && x.u), x && x.s]));
    const liveEntry = new Map(((live && live.rv) || []).map((x) => [canonicalUrl(x && x.u), x]));
    // BRO-8657: a row a later batch took down (a syndicated copy whose original scored) will never show; stop awaiting it.
    if (typeof withdrawn === 'function') for (const [url, key] of [...pending]) if (withdrawn(key)) { withdrawnKeys.push(key); pending.delete(url); }
    for (const [url, key] of [...pending]) {
      if (!liveUrls.has(url)) continue;
      if (wantScore.has(url) && liveScore.get(url) !== wantScore.get(url)) continue; // live, but still the old score
      if ((wantField.get(url) || []).some(([k, v]) => (liveEntry.get(url) || {})[k] !== v)) continue; // live, but still the old byline / date / quote
      log(key, 'verified-live'); verified.push(key); pending.delete(url);
    }
    if (storePending.size) {
      let st = null;
      try { st = await ports.fetchStoreLive(show); } catch { st = null; } // a failed probe is a missed probe
      // Only a store-served response counts: via 'build' means the deploy served it (verified-live will say so), and
      // 'unknown' cannot be attributed. Counting either would credit the store path with the deploy's work.
      if (st && st.urls && st.via === 'store') for (const [url, key] of [...storePending]) if (st.urls.has(url)) { log(key, 'store-live', { via: st.via }); storeLive.push(key); storePending.delete(url); }
      for (const url of [...storePending.keys()]) if (!pending.has(url)) storePending.delete(url); // the deploy got there first
    }
    // Absence needs a live document that answered: a failed poll (live === null) says nothing about the review.
    if (live && typeof live === 'object') for (const [url, key] of [...pendingGone]) if (!liveUrls.has(url)) { gone.push(key); pendingGone.delete(url); }
    if (!pending.size && !pendingGone.size) break;
    if (now() - t0 >= timeoutMs) {
      timedOut = true;
      // The lease stays held (the workflow releases it) and lane-runner re-queues the missing rows; a human hears about it.
      if (typeof ports.pageLiveTimeout === 'function') { try { await ports.pageLiveTimeout({ show, night, missing: [...pending.keys(), ...pendingGone.keys()], ms: now() - t0 }); } catch { /* paging must not fail the batch */ } }
      break;
    }
    await sleep(pollMs);
  }
  // BRO-8658: tell the broadcast a batch is live so the Resend draft is made/refreshed within minutes (optional port).
  if ((verified.length || gone.length) && typeof ports.onVerifiedLive === 'function') { try { ports.onVerifiedLive({ show, night, verified }); } catch { /* a missed nudge is covered by the broadcast cron */ } }
  return { merge: { added: merge.added, replaced: merge.replaced, kept: merge.kept, removed: (merge.removed || []).length, refusedCopies: (merge.refusedCopies || []).length }, verified, storeLive, missing: [...pending.values()], dropped, gone, stillLive: [...pendingGone.values()], notRemoved, withdrawn: withdrawnKeys, refused, timedOut, ms: now() - t0 };
}

// ---- real-world ports (thin; CI wires the deploy) -----------------------------------------------------------------

/** Regenerate only this show's public JSON (the generator's scoped mode leaves the shared hash cache alone). */
function regenShowViaScript({ cwd = process.cwd() } = {}) {
  return (showId) => execFileSync('node', ['scripts/generate-mobile-show-details.js', `--show=${showId}`], { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
}

/** Live fetch with a cache-busting query and no-cache headers, so a CDN copy cannot make a review look live early. */
function fetchLiveShowFrom(baseUrl, { fetchImpl = globalThis.fetch } = {}) {
  return async (showId) => {
    const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/data/shows/${encodeURIComponent(showId)}.json?cb=${Date.now()}`, { headers: { 'cache-control': 'no-cache' } });
    if (!res.ok) throw new Error(`live fetch ${showId}: HTTP ${res.status}`);
    return res.json();
  };
}

/**
 * BRO-8909 stage 3: what the show-refresh store is serving for a show. Reads /show/<slug> (the page carries every review
 * URL) and /show/<slug>/reviews.json, whose x-show-refresh-hash header is 'base' when the build is served and the slice
 * hash when the store's copy is. Returns { via: 'store'|'build'|'unknown', urls: Set<canonical url> }; throws when the
 * page did not answer (a missed probe, never "absent").
 */
// A review-list item as the page serialises it (show-review-items.ts getReviewListItems: url ... reviewScore, one object).
const REVIEW_ROW_RE = /"url":"(https?:\/\/[^"]+)"[^{}]*?"reviewScore":(-?\d+(?:\.\d+)?)/g;

/**
 * BRO-9013: does the store-served data carry every expected review? A URL must be a review row, and where the lane
 * knows the score it published, the row must carry that score (a rescore under a known URL is not live until it does).
 * Pure; `st` is a fetchStoreLiveFrom result, `urls` the expected URLs, `scores` {url: score} (optional).
 * Returns true | false | null (no review row could be read: unknown, the watchdog then does nothing).
 */
function reviewsPresent(st, urls, scores = null) {
  const rows = st && st.reviews instanceof Map ? st.reviews : new Map();
  if (!rows.size) {
    // No review row parsed: absent when none of the URLs is on the page at all (a show with no reviews yet), otherwise
    // the page format is unknown to us (format drift), which is never a reason to re-dispatch.
    const seen = st && st.urls instanceof Set ? st.urls : new Set();
    return (urls || []).some((u) => seen.has(canonicalUrl(u))) ? null : false;
  }
  const want = new Map(Object.entries(scores || {}).map(([u, v]) => [canonicalUrl(u), v]));
  return (urls || []).every((u) => {
    const c = canonicalUrl(u);
    if (!rows.has(c)) return false;
    const w = want.get(c);
    if (!Number.isFinite(w)) return true;
    const got = rows.get(c);
    return Number.isFinite(got) && Math.round(got) === Math.round(w); // the page shows whole points
  });
}

function fetchStoreLiveFrom(baseUrl, { fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  const root = baseUrl.replace(/\/$/, '');
  return async (slug) => {
    if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error(`store probe: bad slug "${slug}"`);
    const cb = Date.now();
    const page = await fetchImpl(`${root}/show/${slug}?cb=${cb}`, { headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!page.ok) throw new Error(`store probe ${slug}: HTTP ${page.status}`);
    const html = await page.text();
    const urls = new Set();
    // BRO-9013: `reviews` holds only review rows (url + reviewScore) from the published review list, never a bare link,
    // so the watchdog can tell "this review is in the published data with this score" from "this URL is on the page".
    const reviews = new Map();
    const text = html.replace(/&amp;/g, '&').replace(/\\u0026/g, '&').replace(/\\\//g, '/');
    for (const m of text.matchAll(/https?:\/\/[^\s"'<>\\]+/g)) { const c = canonicalUrl(m[0]); if (c) urls.add(c); }
    for (const m of text.replace(/\\"/g, '"').matchAll(REVIEW_ROW_RE)) { const c = canonicalUrl(m[1]); if (c) reviews.set(c, Number(m[2])); }
    let via = 'unknown';
    try {
      const rv = await fetchImpl(`${root}/show/${slug}/reviews.json?cb=${cb}`, { headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(timeoutMs) });
      if (rv.ok) {
        const hash = rv.headers && typeof rv.headers.get === 'function' ? rv.headers.get('x-show-refresh-hash') : null;
        via = hash === 'base' ? 'build' : hash ? 'store' : 'unknown';
        const rows = await rv.json();
        if (Array.isArray(rows)) for (const r of rows) { const c = canonicalUrl(r && r.url); if (c) { urls.add(c); reviews.set(c, Number.isFinite(r.reviewScore) ? r.reviewScore : null); } }
      }
    } catch { /* the page alone is enough to see the URL; via stays unknown */ }
    return { via, urls, reviews };
  };
}

/** Rehearsal server: serves a directory over HTTP on a free local port. */
function startStaticServer(dir) {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
    const file = path.resolve(dir, rel);
    if (!file.startsWith(path.resolve(dir) + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => server.close(r)),
  })));
}

/** Dry-run deploy: "ships" the show's public JSON by copying it into the directory the static server serves. */
function dryRunDeploy({ publicDir, liveDir, showId, delayMs = 0 }) {
  return async () => {
    const copy = () => {
      fs.mkdirSync(path.join(liveDir, 'data', 'shows'), { recursive: true });
      fs.copyFileSync(path.join(publicDir, 'data', 'shows', `${showId}.json`), path.join(liveDir, 'data', 'shows', `${showId}.json`));
    };
    if (delayMs > 0) setTimeout(copy, delayMs); else copy(); // a delay models the CDN lag the poll exists for
  };
}

module.exports = {
  toCalendarDay,
  DEFAULT_POLL_MS, DEFAULT_TIMEOUT_MS, mergeShowRows, createReviewsFilePort, publishLaneReviews,
  regenShowViaScript, fetchLiveShowFrom, fetchStoreLiveFrom, reviewsPresent, startStaticServer, dryRunDeploy,
};
