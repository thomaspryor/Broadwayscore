#!/usr/bin/env node
/**
 * Collect written audience reviews for the Audience Take (BRO-9266).
 *
 * Writes audience-text/<source>/<showId>.json in the PRIVATE core-data
 * checkout (see scripts/lib/audience-text-store.js). Each run adds what is new
 * since the last run and backfills older reviews up to --cap per show, within
 * a time budget; an unfinished backfill resumes on the next run.
 * Theatr comments are collected inside scrape-theatr-audience.js instead,
 * because its refresh token is single-use.
 *
 * Usage:
 *   node scripts/collect-audience-text.js --source=show-score|broadway-com|mezzanine
 *        [--scope=active|all] [--shows=a,b] [--budget-min=40] [--cap=300]
 *        [--dry-run] [--probe] [--verbose]
 *
 *   --scope=active  open and in-previews shows, plus shows closed in the last 60 days (default)
 *   --scope=all     every show the source has a page for (backfill)
 *   --dry-run       fetch and count, write nothing
 *   --probe         mezzanine only: print diary-entry field names and types
 *                   (never values) for 3 shows and store nothing
 *
 * Env: AUDIENCE_TEXT_DIR (local runs; CI uses /tmp/core-data-checkout),
 *      MEZZANINE_APP_ID + MEZZANINE_SESSION_TOKEN (mezzanine).
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/cli-help').exitOnHelp(module);

const fs = require('fs');
const path = require('path');
const store = require('./lib/audience-text-store');
const { isBotChallenge, extractJsonLdRating } = require('./lib/broadway-com-rating-parser');

const ACTIVE_CLOSED_DAYS = 60;
const SHOW_SCORE_PER_PAGE = 50;
const PAGE_DELAY_MS = 1000;
const SHOW_DELAY_MS = 1500;

function parseArgs(argv) {
  const get = (k) => { const a = argv.find(x => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : null; };
  return {
    source: get('source'),
    scope: get('scope') || 'active',
    shows: get('shows') ? get('shows').split(',').map(s => s.trim()).filter(Boolean) : null,
    budgetMin: Number(get('budget-min') || 40),
    cap: Number(get('cap') || store.DEFAULT_CAP),
    dryRun: argv.includes('--dry-run'),
    probe: argv.includes('--probe'),
    verbose: argv.includes('--verbose'),
  };
}

/** Which shows to visit, running shows first. Pure, for tests. */
function selectShows(shows, { scope = 'active', only = null, now = new Date() } = {}) {
  const cutoff = new Date(now.getTime() - ACTIVE_CLOSED_DAYS * 864e5).toISOString().slice(0, 10);
  const rank = (s) => (s.status === 'open' ? 0 : s.status === 'previews' ? 1 : 2);
  return shows
    .filter(s => {
      if (only) return only.includes(s.id);
      if (scope === 'all') return true;
      if (s.status === 'open' || s.status === 'previews') return true;
      return s.status === 'closed' && !!s.closingDate && s.closingDate >= cutoff;
    })
    .sort((a, b) => rank(a) - rank(b));
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Stable sort: never-fetched first, then oldest fetchedAt; ties keep the input order. Pure, for tests. */
function oldestFirst(items, fetchedAtOf) {
  return items
    .map((it, i) => ({ it, i, at: fetchedAtOf(it) || '' }))
    .sort((a, b) => a.at.localeCompare(b.at) || a.i - b.i)
    .map(x => x.it);
}

// ---- Show Score: public /api/v2/trusted_reviews, newest first ----
// The API answers 204 No Content for a show with no reviews yet. The scraper chain treats that
// as a failure and walks every paid tier, so ask directly first and only fall back on a real error.
function directGet(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = require('https').get(url, { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; BroadwayScorecard/1.0)' }, timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function showScoreJSON(url, { get = directGet, fallback } = {}) {
  try {
    const r = await get(url);
    if (r.status === 204) return { reviews: [], totalCount: 0, noContent: true };
    if (r.status === 200) return JSON.parse(r.body);
  } catch { /* direct blocked or bad body: use the scraper chain */ }
  return fallback(url);
}

async function collectShowScore(show, ctx) {
  const url = ctx.showScoreUrls[show.id];
  if (!url) return { skipped: 'no Show Score page' };
  const stored = store.readShowText(ctx.dir, 'show-score', show.id);
  // A changed page URL (e.g. a corrected production match) means the stored reviews are another run's: start over.
  const replace = !!(stored && stored.sourceRef && stored.sourceRef.url !== url);
  const prev = replace ? null : stored;
  let numericId = prev && prev.sourceRef ? prev.sourceRef.showId : null;
  if (!numericId) {
    // The page is plain HTML: try the free direct fetch before the paid chain.
    let html = await ctx.fetchPage(url, { directOnly: true, skipVerify: true }).catch(() => '');
    if (!store.extractShowScoreId(html)) html = await ctx.fetchPage(url);
    numericId = store.extractShowScoreId(html);
    if (!numericId) return { skipped: 'no show id on page' };
  }
  const res = await store.collectPaged({
    fetchPage: async (page) => {
      if (page > 1) await sleep(PAGE_DELAY_MS);
      const api = `https://www.show-score.com/api/v2/trusted_reviews?show_id=${numericId}&page=${page}&per_page=${SHOW_SCORE_PER_PAGE}&sort=newest_first`;
      const data = await (ctx.showScoreJSON || ctx.fetchJSON)(api);
      // Past the last page the API answers 200 with an empty list; 204 means the show has none at all.
      // A 204 mid-walk is a glitch, so keep the resume point instead of marking the show complete.
      if (data && data.noContent && page > 1) throw new Error('Show Score answered 204 mid-walk');
      // A response without a reviews array is an error, never "no more reviews".
      if (!data || !Array.isArray(data.reviews)) throw new Error('Show Score reviews API returned no reviews array');
      return { rows: data.reviews.map(store.normalizeShowScore).filter(Boolean), more: data.reviews.length > 0, total: data.totalCount ?? null };
    },
    knownIds: (prev && prev.reviews || []).map(r => r.id),
    storedCount: (prev && prev.count) || 0,
    complete: !!(prev && prev.complete),
    resumePage: prev && prev.resumePage,
    cap: ctx.cap,
    deadline: ctx.deadline,
  });
  const out = finish(ctx, 'show-score', show, res.rows, { sourceRef: { url, showId: numericId }, totalOnSource: res.total, complete: res.complete, resumePage: res.resumePage }, { replace });
  if (res.error) out.warning = `stopped at page ${res.resumePage}: ${res.error.message}`;
  return out;
}

// ---- Broadway.com: the newest 10 reviews in the show page's JSON-LD ----
async function collectBroadwayCom(show, ctx) {
  const bc = ctx.buzz[show.id] && ctx.buzz[show.id].sources && ctx.buzz[show.id].sources.broadwayCom;
  const url = bc && bc.url;
  if (!url) return { skipped: 'no Broadway.com page' };
  const html = await ctx.fetchPage(url);
  const raw = store.extractJsonLdReviews(html);
  // No reviews and no rating block means a challenge page or a changed layout, not "no reviews".
  if (!raw.length && isBotChallenge(html)) throw new Error('Broadway.com page had no review data (blocked)');
  // Some pages (e.g. closed runs) carry no review block at all: nothing to collect, and not an error.
  if (!raw.length && !extractJsonLdRating(html)) return { skipped: 'no reviews in the page data' };
  const rows = raw.map(store.normalizeBroadwayCom).filter(Boolean);
  const stored = store.readShowText(ctx.dir, 'broadway-com', show.id);
  const replace = !!(stored && stored.sourceRef && stored.sourceRef.url !== url);
  // Only 10 are on the page, so the stored set grows by visiting weekly; it is never "complete".
  return finish(ctx, 'broadway-com', show, rows, { sourceRef: { url }, totalOnSource: bc.reviewCount || null, complete: false }, { replace });
}

// ---- Mezzanine: Parse DiaryEntry rows with a public written review ----
const MEZZANINE_PAGE = 100;
// Only the public fields; the member's private `notes` diary is never requested.
const MEZZANINE_KEYS = 'objectId,review,rating,reviewAdded,createdAt,isPrivate,reviewIsPrivate';
function mezzanineProdIds(show, ctx) {
  const mz = ctx.buzz[show.id] && ctx.buzz[show.id].sources && ctx.buzz[show.id].sources.mezzanine;
  return mz && Array.isArray(mz.prodIds) ? mz.prodIds.filter(Boolean) : [];
}
function mezzanineWhere(prodIds) {
  return {
    production: { $in: prodIds.map(objectId => ({ __type: 'Pointer', className: 'Production', objectId })) },
    review: { $exists: true },
    reviewIsPrivate: { $ne: true },
    isPrivate: { $ne: true },
  };
}

async function collectMezzanine(show, ctx) {
  const prodIds = mezzanineProdIds(show, ctx);
  if (!prodIds.length) return { skipped: 'no Mezzanine production' };
  const prev = store.readShowText(ctx.dir, 'mezzanine', show.id);
  const ref = prodIds.slice().sort().join(',');
  // Privacy: every run walks the current public set from the top. A finished walk replaces
  // what we hold, so a review the member later deletes or marks private drops out too.
  // Mezzanine has few written reviews per show (a few pages of 100), so this stays cheap.
  const res = await store.collectPaged({
    fetchPage: async (page) => {
      if (page > 1) await sleep(PAGE_DELAY_MS);
      const data = await ctx.queryParse('DiaryEntry', {
        where: mezzanineWhere(prodIds), keys: MEZZANINE_KEYS, order: '-createdAt',
        limit: MEZZANINE_PAGE, skip: (page - 1) * MEZZANINE_PAGE, _method: 'GET',
      });
      if (!data || !Array.isArray(data.results)) throw new Error('Mezzanine query returned no results array');
      return { rows: data.results.map(store.normalizeMezzanine).filter(Boolean), more: data.results.length > 0 };
    },
    knownIds: [],
    cap: ctx.cap,
    deadline: ctx.deadline,
  });
  const finished = !res.error && res.resumePage == null;
  // An unfinished walk only adds; a changed production set must not keep another run's reviews.
  const replace = finished || !!(prev && prev.sourceRef && prev.sourceRef.prodIds !== ref);
  const out = finish(ctx, 'mezzanine', show, res.rows, { sourceRef: { prodIds: ref }, totalOnSource: null, complete: finished, resumePage: null }, { replace });
  if (finished && prev && !ctx.dryRun) {
    // writeShowText counts every row as new on a replace; report the real change instead.
    const before = new Set((prev.reviews || []).map(r => r.id));
    const after = new Set(store.readShowText(ctx.dir, 'mezzanine', show.id).reviews.map(r => r.id));
    out.added = [...after].filter(id => !before.has(id)).length;
    out.removed = [...before].filter(id => !after.has(id)).length;
  }
  if (res.error) out.warning = `stopped at page ${res.resumePage}: ${res.error.message}`;
  return out;
}

async function probeMezzanine(show, ctx) {
  const prodIds = mezzanineProdIds(show, ctx);
  if (!prodIds.length) return { skipped: 'no Mezzanine production' };
  const res = await ctx.queryParse('DiaryEntry', {
    where: { production: { __type: 'Pointer', className: 'Production', objectId: prodIds[0] } },
    order: '-createdAt', limit: 20, _method: 'GET',
  });
  const rows = (res && res.results) || [];
  return { probe: describeFields(rows), rows: rows.length };
}

/** Field name -> { type, filled } over rows. Never returns a value. */
function describeFields(rows) {
  const out = {};
  for (const r of rows) {
    for (const [k, v] of Object.entries(r || {})) {
      const type = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'object' ? (v.__type || 'object') : typeof v;
      const f = out[k] || (out[k] = { type, filled: 0, maxLen: 0 });
      const filled = typeof v === 'string' ? v.trim().length > 0 : v != null;
      if (filled) f.filled++;
      if (typeof v === 'string') f.maxLen = Math.max(f.maxLen, v.length);
    }
  }
  return out;
}

function finish(ctx, source, show, rows, meta, { replace = false } = {}) {
  if (ctx.dryRun) return { fetched: rows.length, added: 0, total: null };
  const { added, total } = store.writeShowText(ctx.dir, source, show.id, rows, meta, { cap: ctx.cap, replace });
  return { fetched: rows.length, added, total, complete: meta.complete };
}

const COLLECTORS = { 'show-score': collectShowScore, 'broadway-com': collectBroadwayCom, mezzanine: collectMezzanine };

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!COLLECTORS[opts.source]) {
    console.error(`--source must be one of: ${Object.keys(COLLECTORS).join(', ')} (theatr runs inside scrape-theatr-audience.js)`);
    process.exit(1);
  }
  const dir = store.resolveTextDir();
  if (!dir && !opts.dryRun && !opts.probe) {
    console.error('No private text dir: set AUDIENCE_TEXT_DIR, or run in CI with the core-data checkout. Use --dry-run to only fetch.');
    process.exit(1);
  }

  // secret-optional: MEZZANINE_APP_ID only the --source=mezzanine step needs it
  // secret-optional: MEZZANINE_SESSION_TOKEN only the --source=mezzanine step needs it
  if (opts.source === 'mezzanine' && !(process.env.MEZZANINE_APP_ID && process.env.MEZZANINE_SESSION_TOKEN)) {
    console.error('MEZZANINE_APP_ID and MEZZANINE_SESSION_TOKEN must be set.');
    process.exit(1);
  }

  const root = path.join(__dirname, '..');
  const shows = JSON.parse(fs.readFileSync(path.join(root, 'data/shows.json'), 'utf8')).shows;
  const ctx = {
    dir,
    cap: opts.cap,
    dryRun: opts.dryRun,
    deadline: Date.now() + opts.budgetMin * 60 * 1000,
    buzz: JSON.parse(fs.readFileSync(path.join(root, 'data/audience-buzz.json'), 'utf8')).shows || {},
    showScoreUrls: JSON.parse(fs.readFileSync(path.join(root, 'data/show-score-urls.json'), 'utf8')).shows || {},
  };
  // Loaded only for the sources that fetch pages: the Mezzanine job installs no npm packages.
  const scraper = opts.source === 'mezzanine' ? null : require('./lib/scraper');
  const { withTimeout } = require('./lib/with-timeout');
  if (scraper) ctx.fetchPage = (url, o = { renderJs: true }) => withTimeout(scraper.fetchPage(url, o), 60000, { message: `fetchPage timeout: ${url}` })
    .then(r => (typeof r === 'string' ? r : (r && (r.content || r.html)) || ''));
  if (scraper) ctx.fetchJSON = (url) => scraper.fetchJSON(url);
  if (scraper) ctx.showScoreJSON = (url) => showScoreJSON(url, { fallback: ctx.fetchJSON });
  ctx.queryParse = (cls, body) => require('./lib/mezzanine-parse-client').queryParse(cls, body);

  let list = selectShows(shows, { scope: opts.scope, only: opts.shows });
  // Least recently collected first (never-collected before all), so a run that hits its
  // time budget leaves different shows for next week instead of starving the same tail.
  list = oldestFirst(list, (s) => { const d = store.readShowText(dir, opts.source, s.id); return d && d.fetchedAt; });
  if (opts.source === 'mezzanine') list = list.filter(s => mezzanineProdIds(s, ctx).length);
  if (opts.probe) list = list.slice(0, 3);
  const collect = opts.probe ? probeMezzanine : COLLECTORS[opts.source];
  console.log(`${opts.source}: ${list.length} shows (scope=${opts.scope}${opts.dryRun ? ', dry run' : ''}), budget ${opts.budgetMin} min, cap ${opts.cap}`);

  const sum = { visited: 0, added: 0, errors: 0, skipped: 0, stoppedForTime: false };
  let authFailed = false;
  for (const show of list) {
    if (Date.now() > ctx.deadline) { sum.stoppedForTime = true; break; }
    try {
      const r = await collect(show, ctx);
      if (r.skipped) { sum.skipped++; if (opts.verbose) console.log(`  skip ${show.id}: ${r.skipped}`); continue; }
      sum.visited++;
      if (r.probe) {
        console.log(`  probe ${show.id}: ${r.rows} entries`);
        for (const [k, f] of Object.entries(r.probe)) console.log(`    ${k}: ${f.type} filled=${f.filled}${f.maxLen ? ` maxLen=${f.maxLen}` : ''}`);
        continue;
      }
      sum.added += r.added;
      if (r.warning) console.log(`  ${show.id}: ${r.warning}`);
      if (r.added || opts.verbose) console.log(`  ${show.id}: fetched ${r.fetched}, +${r.added}${r.total != null ? `, ${r.total} stored` : ''}${r.complete === false && opts.source === 'show-score' ? ' (more next run)' : ''}`);
    } catch (e) {
      sum.errors++;
      console.log(`  error ${show.id}: ${e.message}`);
      if (e.authFailed || e.isAuth) { authFailed = true; break; }
    }
    await sleep(SHOW_DELAY_MS);
  }
  console.log(`\nDone: ${sum.visited} shows, ${sum.added} new reviews, ${sum.skipped} skipped, ${sum.errors} errors${sum.stoppedForTime ? ' (time budget reached, resumes next run)' : ''}`);
  if (scraper) await scraper.cleanup().catch(() => {});
  // Fail the job only when nothing worked, so one bad page never blocks the push of the rest.
  process.exit(authFailed || (sum.errors > 0 && sum.visited === 0) ? 1 : 0);
}

if (require.main === module) {
  main().catch(e => { console.error('Fatal:', e); process.exit(1); });
}

module.exports = { parseArgs, selectShows, oldestFirst, describeFields, mezzanineWhere, collectShowScore, collectBroadwayCom, collectMezzanine, showScoreJSON };
