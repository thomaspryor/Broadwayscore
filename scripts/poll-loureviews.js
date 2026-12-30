#!/usr/bin/env node
/**
 * poll-loureviews.js — discover & ingest LouReviews (loureviews.blog) reviews
 * for shows currently in our DB.
 *
 * loureviews.blog is Louise Penn's WordPress blog. Every post sits under her
 * account, but a team also writes for it; Louise names the colleague in the
 * first lines, which postCritic() reads (BRO-10282). Rather than per-show API searches (800+ calls), we pull
 * her recent feed ONCE via wp-json and match titles against shows.json using the
 * pure helpers in scripts/lib/loureviews-match.js (unit-tested).
 *
 * Discovered posts are ingested as full-text review-text files (outletId
 * "loureviews", critic from postCritic). They are NOT scored here — the downstream
 * llm-ensemble-score + rebuild pipeline (same as every other source) scores them
 * and its wrong-production check is the final safety net against any mis-match.
 *
 * Usage:
 *   node scripts/poll-loureviews.js [--days=45] [--since=YYYY-MM-DD] [--dry-run] [--limit=N]
 *
 * Exit 0 always (a poller failure must not red a cron); writes a summary and a
 * machine-readable count to stdout. New-file count drives the workflow's
 * score/rebuild gate.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { parseReviewPost, parsePlainPost, postVenue, matchPostToShow } = require('./lib/loureviews-match');
const { extractArticleTextFromUrl, extractPublishDate } = require('./lib/article-extractor');
const { buildManualReviewFields, detectIngestCollision } = require('./lib/manual-review-fields');
const { createOrMergeReviewFile } = require('./lib/review-file-writer');
const { generateReviewFilename } = require('./lib/review-normalization');
const { isDurablyRejected, recordDurableRejection, bucketWriteResult } = require('./lib/ingest-rejection-cache');
const { extractBylineFromText } = require('./lib/byline-from-text');
const { normalizeUrl } = require('./lib/poller-blocklist');
const { loureviewsUrlsOnDisk } = require('./lib/loureviews-match');

const WP_BASE = 'https://loureviews.blog/wp-json/wp/v2/posts';
const REPO_ROOT = path.join(__dirname, '..');
const SHOWS_PATH = path.join(REPO_ROOT, 'data', 'shows.json');
const REVIEW_TEXTS_DIR = path.join(REPO_ROOT, 'data', 'review-texts');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';

function arg(name, dflt) {
  const a = process.argv.slice(2).find((x) => x.startsWith(`--${name}=`));
  return a ? a.split('=').slice(1).join('=') : dflt;
}
/** Who wrote the post: the colleague its opening lines name, else Louise Penn. `text` may be the feed excerpt's HTML. */
function postCritic(text) {
  const hit = extractBylineFromText('loureviews', String(text || '').replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' '));
  return (hit && hit.name) || 'Louise Penn';
}
const hasFlag = (n) => process.argv.slice(2).includes(`--${n}`);

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60000), headers: { 'User-Agent': UA, Accept: 'application/json' }, redirect: 'follow' });
  if (!res.ok) throw httpError(res);
  return res.json();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ARTICLE_GAP_MS = 2000; // the fourth back-to-back article of a run was refused with HTTP 429 (BRO-10335)
const RUN_BUDGET_MS = 12 * 60000; // the job is killed at 20 minutes, and a killed job saves nothing
/** An HTTP failure, carrying the wait the site asked for (Retry-After in seconds, capped at a minute). */
function httpError(res) {
  const secs = Number(res.headers.get('retry-after'));
  return Object.assign(new Error(`HTTP ${res.status}`), { status: res.status, retryMs: secs > 0 ? Math.min(secs, 60) * 1000 : null });
}
/** Three tries. A plain "no" (400 past the last feed page, 404, 410) is an answer, not a failure. */
async function fetchPatiently(url, get, wait = sleep) {
  for (let attempt = 1; ; attempt++) {
    try { return await get(url); } catch (e) {
      if ([400, 404, 410].includes(e.status) || attempt === 3) throw e;
      await wait(e.retryMs || (e.status === 429 ? 20000 : 5000) * attempt);
    }
  }
}
async function fetchHtml(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60000), headers: { 'User-Agent': UA }, redirect: 'follow' });
  if (!res.ok) throw httpError(res);
  return res.text();
}

// Compute the date floor (ISO) from --since or --days (default 45).
function dateFloor() {
  const since = arg('since');
  if (since) return `${since}T00:00:00`;
  const days = parseInt(arg('days', '45'), 10);
  // Date.now() is fine in a script (not a resumable workflow). Subtract days.
  const ms = Date.now() - days * 86400000;
  return new Date(ms).toISOString().slice(0, 19);
}

const MAX_PAGES = 60; // the whole blog was 39 pages in December 2026

/** The last 60 days first, so older posts that keep failing can never use up the time a new review needs. */
function newPostsFirst(posts, now = Date.now()) {
  const isNew = (p) => now - Date.parse(p.date) < 60 * 86400000;
  return [...posts.filter(isNew), ...posts.filter((p) => !isNew(p))];
}
const outOfTime = (startedAt, now = Date.now()) => now - startedAt > RUN_BUDGET_MS;

async function main() {
  const startedAt = Date.now();
  const dryRun = hasFlag('dry-run');
  const limit = parseInt(arg('limit', '0'), 10) || Infinity;
  const after = dateFloor();
  const shows = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8')).shows;

  // Paginate the feed since the floor (oldest-first so partial runs are stable).
  let posts = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `${WP_BASE}?after=${encodeURIComponent(after)}&per_page=100&page=${page}&orderby=date&order=asc&_fields=id,date,link,title,excerpt`;
    let batch;
    try { batch = await fetchPatiently(url, fetchJson); } catch (e) {
      if (e.status === 400) break; // page past the end
      console.log(`::warning:: feed page ${page} failed three times (${e.message}); newer posts were not read this run`); break;
    }
    if (!Array.isArray(batch) || batch.length === 0) break;
    posts = posts.concat(batch);
    if (batch.length < 100) break;
    if (page === MAX_PAGES) console.log('::warning:: hit the fetch cap — a large backfill may be truncated; narrow --since or re-run.');
  }
  console.log(`Fetched ${posts.length} posts since ${after.slice(0, 10)}`);

  const summary = { matched: 0, ingested: 0, skippedExisting: 0, rejected: 0, refused: 0, collisions: 0, weak: 0, errors: 0 };
  const onDisk = loureviewsUrlsOnDisk(REVIEW_TEXTS_DIR);
  for (const p of newPostsFirst(posts)) {
    if (summary.ingested >= limit) break;
    if (outOfTime(startedAt)) { console.log('::notice::time budget reached; the next run picks up the remaining posts'); break; }
    const parsed = parseReviewPost(p.title && p.title.rendered) || parsePlainPost(p.title && p.title.rendered);
    if (!parsed) continue;
    // venue-write-guard-ok: the theatre named in the post is only compared with ours, never saved
    const m = matchPostToShow(parsed.showTitle, shows, { date: p.date, venue: postVenue(p.title.rendered), fullTitle: parsed.fullTitle, strict: parsed.strict });
    if (!m) continue;
    summary.matched++;
    const showDir = path.join(REVIEW_TEXTS_DIR, m.showId);
    const excerptCritic = postCritic(p.excerpt && p.excerpt.rendered);
    const target = path.join(showDir, generateReviewFilename('loureviews', excerptCritic));
    // An excerpt that names nobody may still be a colleague's: Louise's own file must not hide it (BRO-10282).
    if (onDisk.has(normalizeUrl(p.link)) || (excerptCritic !== 'Louise Penn' && fs.existsSync(target))) { summary.skippedExisting++; continue; }
    // BRO-2926: a permanently refused post never lands a file, so the exists
    // check above never skips it; without this it is re-fetched every poll.
    if (isDurablyRejected(showDir, p.link)) { summary.rejected++; continue; }
    try {
      await sleep(ARTICLE_GAP_MS);
      const html = await fetchPatiently(p.link, fetchHtml);
      const text = extractArticleTextFromUrl(html, p.link);
      if (!text || text.length < 300) { summary.weak++; console.log(`  weak-extract ${m.showId} (${text ? text.length : 0}c)`); continue; }
      const publishDate = (p.date || '').slice(0, 10) || extractPublishDate(html, p.link) || null;
      const criticName = postCritic(text) === 'Louise Penn' ? excerptCritic : postCritic(text);
      if (fs.existsSync(path.join(showDir, generateReviewFilename('loureviews', criticName)))) { summary.skippedExisting++; continue; }
      const collision = detectIngestCollision({ showDir, outletId: 'loureviews', criticName, url: p.link, publishDate, forceClearStale: false });
      if (!collision.ok) { summary.collisions++; console.log(`  collision ${m.showId}: ${collision.reason}`); continue; }
      if (dryRun) { summary.ingested++; console.log(`  [dry] would ingest ${m.showId} <- ${parsed.showTitle} (${text.length}c, ${publishDate})`); continue; }
      // operatorTrust:false — automated poller, not an operator vouching for the
      // review. Stays subject to all guards (see manual-review-fields.js; Notion 386637c5).
      const fields = buildManualReviewFields({ humanScore: null, provisional: false, fullText: text, originalScore: null, originalScoreSource: null, publishDate, operatorTrust: false });
      const result = createOrMergeReviewFile(m.showId, {
        outletId: 'loureviews', outlet: 'LouReviews', criticName,
        url: p.link, source: 'loureviews-poller', fields,
      }, { dryRun: false });
      const bucket = bucketWriteResult(result);
      if (bucket === 'written') {
        summary.ingested++;
        console.log(`  ${result.action} ${m.showId} <- ${parsed.showTitle} (${text.length}c, ${publishDate})`);
      } else if (bucket === 'durable') {
        summary.rejected++;
        recordDurableRejection(showDir, { url: p.link, outletId: 'loureviews', reason: result.reason, source: 'loureviews-poller' });
        console.log(`  rejected ${m.showId}: ${result.reason} (permanent; recorded, not retried)`);
      } else if (bucket === 'refused') {
        summary.refused++;
        console.log(`  refused ${m.showId}: ${result.reason}`);
      } else { summary.skippedExisting++; }
    } catch (e) {
      summary.errors++;
      console.log(`  error ${m.showId}: ${e.message}`);
    }
  }

  console.log(`\nLouReviews poll: matched=${summary.matched} ingested=${summary.ingested} existing=${summary.skippedExisting} rejected=${summary.rejected} refused=${summary.refused} collisions=${summary.collisions} weak=${summary.weak} errors=${summary.errors}`);
  console.log(`__LOUREVIEWS_NEW__=${summary.ingested}`);
}

if (require.main === module) main().catch((e) => { console.error('poll-loureviews fatal:', e.stack || e.message); console.log('__LOUREVIEWS_NEW__=0'); process.exit(0); });
module.exports = { postCritic, fetchPatiently, httpError, newPostsFirst, outOfTime };
