'use strict';

// The weekly analyst's posts from somewhere other than the Arctic Shift
// archive (BRO-10135). Reddit blocked that archive in December 2026 and the
// cost import stopped with it. The owner approved reading this one author's
// posts through Bright Data's Reddit dataset (2026-12-29); Reddit stays
// retired for everything else but the owner's own posts (owner-posts.js). Off switch: reddit.analystReader in
// config/retired-sources.json (scripts/lib/reddit-status.js).
//
// Three parts: normalize a dataset record to the archive's post shape, find
// and collect the posts we do not hold, and keep the figure lines of every post
// seen (never the commentary) in the private checkout so an outage never erases the trailing window the fit check needs.
const fs = require('node:fs');
const path = require('node:path');
const { decodeHTML } = require('entities');
const { isRelevantPost, extractCostsFromPost, extractWeeklyFinancialsFromPost } = require('./reddit-grosses');
const { checkPrivate } = require('./waltz-observations');
const { recordProviderCall } = require('./provider-telemetry');
const { isAnalystReaderEnabled } = require('./reddit-status');
const { consultBrightData } = require('./brightdata-caps');

const AUTHOR = 'Boring_Waltz_9545';
const DATASET = 'gd_lvz8ah06191smkebj4';
const API = 'https://api.brightdata.com/datasets/v3';
const JOB_TIMEOUT_MS = 270_000;
const POLL_MS = 5_000;
// Billed per record returned ($1.50 per 1,000), so both calls are capped.
const DISCOVER_LIMIT = 10;
const COLLECT_LIMIT = 15;
const KEEP_DAYS = 200; // the fit window is 84 days
const MAX_BYTES = 8 * 1024 * 1024;
const POST_URL_RE = /^https:\/\/www\.reddit\.com\/r\/broadway\/comments\/([a-z0-9]{4,16})(?:\/[^/?#\\\s]*)?\/?$/i;

// The dataset's markdown drops the bold around a show name, which is what the
// parsers key on: "➡ Maybe Happy Ending  - $726k gross". The dash can touch the
// name ("Buena Vista Social Club-"), and a colon or dash inside it stays.
const PRICED_HEADING_RE = /^(.+?)\s*[-–—]\s*(?=~?\$\s*[\d.])/u;
// Any other arrow line still starts a new block. Left plain, the figures under
// it would be read as the previous show's.
const HEADING_NAME_RE = /^.+?(?=\s+[-–—]|[-–—]\s|\s*:?\s*$)/u;

/** The dataset's text in the shape scripts/lib/reddit-grosses.js parses. */
function normalizeCollectedText(text) {
  return decodeHTML(String(text || '')).split('\n').map((raw) => {
    const line = raw.trim();
    const arrow = /^➡\uFE0F?\s*/u.exec(line);
    if (!arrow) return line;
    const rest = line.slice(arrow[0].length).replace(/[\\*]/g, '').trim();
    const priced = PRICED_HEADING_RE.exec(rest);
    const name = (priced ? priced[1] : HEADING_NAME_RE.exec(rest)?.[0] || '').trim();
    return name ? `➡ ***${name}*** - ${rest.slice(priced ? priced[0].length : name.length)}` : line;
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const figureCount = (post) => extractCostsFromPost(post.selftext).length + extractWeeklyFinancialsFromPost(post.selftext).length;

/** Did the parsers read this post? Two costs under one heading means a heading was missed. */
function readsCleanly(post) {
  const names = extractCostsFromPost(post.selftext).map((c) => c.showName);
  return figureCount(post) > 0 && new Set(names).size === names.length;
}

/** One dataset record as an archive-shaped post, or null when it is not his r/Broadway post. */
function normalizeCollectedPost(record, now = Date.now()) {
  if (!record || record.error || typeof record.title !== 'string') return null;
  if (String(record.user_posted || '').toLowerCase() !== AUTHOR.toLowerCase()) return null;
  if (String(record.community_name || '').replace(/^r\//i, '').toLowerCase() !== 'broadway') return null;
  const id = POST_URL_RE.exec(record.url || '')?.[1];
  if (!id || String(record.post_id || '').replace(/^t3_/, '') !== id) return null;
  const ms = Date.parse(record.date_posted);
  if (!Number.isFinite(ms) || ms <= 0 || ms > now) return null;
  return {
    id,
    author: AUTHOR,
    subreddit: 'Broadway',
    title: decodeHTML(record.title),
    selftext: normalizeCollectedText(record.description_markdown || record.description),
    created_utc: Math.floor(ms / 1000),
    permalink: new URL(record.url).pathname,
  };
}

/**
 * Union by post id, newest first. A later list wins, so pass the best source
 * last, unless its copy holds fewer figures (emptied, removed or cut short).
 */
function mergePosts(...lists) {
  const byId = new Map();
  for (const post of lists.flat()) {
    const held = byId.get(post.id);
    if (!held || figureCount(post) >= figureCount(held)) byId.set(post.id, post);
  }
  return [...byId.values()].sort((a, b) => b.created_utc - a.created_utc);
}

async function api(token, url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * Run one dataset job to its end. Throws a fixed message on any failure: the
 * upstream text never reaches the public Actions log.
 */
async function runDatasetJob(token, query, inputs, timeoutMs = JOB_TIMEOUT_MS) {
  if (!consultBrightData({ zone: 'datasets' }).allowed) {
    console.warn('  reader: Bright Data capped');
    throw new Error('Reader job failed');
  }
  let status = 'error';
  try {
    const job = await api(token, `${API}/trigger?dataset_id=${DATASET}&include_errors=true${query}`,
      { method: 'POST', body: JSON.stringify(inputs) });
    if (!/^[\w-]+$/.test(job?.snapshot_id || '')) throw new Error('no job');
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      // One failed poll must not abandon a job already billed.
      const state = (await api(token, `${API}/progress/${job.snapshot_id}`).catch(() => null))?.status;
      if (state === 'ready') break;
      if (state === 'failed') throw new Error('job failed');
      if (Date.now() > deadline) { status = 'timeout'; throw new Error('job timeout'); }
    }
    const records = await api(token, `${API}/snapshot/${job.snapshot_id}?format=json`);
    if (!Array.isArray(records)) throw new Error('bad snapshot');
    status = 200;
    return records;
  } catch (error) {
    // Only an HTTP status or a fixed word: the rest may carry upstream text.
    if (status === 'error') status = /^HTTP \d{3}$/.test(error.message) ? error.message : 'error';
    console.warn(`  reader: ${status}`);
    throw new Error('Reader job failed');
  } finally {
    // Its own provider name: dataset jobs are billed apart from the SERP and
    // unlocker requests that attributedPct compares 'brightdata' rows with.
    recordProviderCall({ provider: 'brightdata-datasets', host: 'reddit.com', fn: 'dataset', success: status === 200, status });
  }
}

const DISCOVER_QUERY = `&type=discover_new&discover_by=keyword&limit_per_input=${DISCOVER_LIMIT}`;
const DISCOVER_INPUT = [{ keyword: 'GROSSES ANALYSIS- Week Ending', date: 'Past month', sort_by: 'Relevance', num_of_posts: DISCOVER_LIMIT }];

/** Post URLs a web search shows for his weekly heading, for when Reddit's own search misses it. */
async function searchUrls(serpQuery) {
  const rows = await serpQuery('site:reddit.com/r/Broadway "Estimated percentage recouped"', {
    log: () => {}, emptyAuthoritative: false, secondOpinion: false,
    dateRange: { dateMin: new Date(Date.now() - 8 * 86400_000), dateMax: new Date() },
  });
  return (rows || []).map((r) => r.url).filter((u) => POST_URL_RE.test(u || ''));
}

/**
 * His recent posts plus any in `wantIds` (known posts we hold no copy of).
 * Never throws.
 * @param {{token?: string, haveIds?: Iterable<string>, wantIds?: string[], serpQuery?: Function, runJob?: Function}} options
 * @returns {Promise<{ok: boolean, posts: object[]}>} ok is false when no readable post came back
 */
async function readNewPosts({ token = process.env.BRIGHTDATA_TOKEN, haveIds = [], wantIds = [], serpQuery, runJob = runDatasetJob, enabled = isAnalystReaderEnabled() } = {}) {
  if (!token || !enabled) return { ok: false, posts: [] };
  // A weekly post our parser reads nothing from is a changed layout, not data.
  const usable = (records) => records.map((r) => normalizeCollectedPost(r)).filter((p) => p && isRelevantPost(p) && readsCleanly(p));

  const have = new Set(haveIds);
  const collect = async () => {
    const urls = new Map(wantIds.filter((id) => !have.has(id)).map((id) => [id, `https://www.reddit.com/r/Broadway/comments/${id}/`]));
    const hits = serpQuery ? await searchUrls(serpQuery).catch(() => []) : [];
    for (const url of hits) {
      const id = POST_URL_RE.exec(url)[1];
      if (!have.has(id)) urls.set(id, url);
    }
    // The newest find first: it is the one a cap must not drop.
    const inputs = [...urls.values()].reverse().slice(0, COLLECT_LIMIT).map((url) => ({ url }));
    return inputs.length ? usable(await runJob(token, '', inputs)) : null;
  };
  // Two independent ways to a new post: Reddit's own search returned nothing
  // on about half of our test calls, and a web index can lag by a day. Each
  // job takes one to four minutes, so they run together.
  const [searched, collected] = (await Promise.allSettled([runJob(token, DISCOVER_QUERY, DISCOVER_INPUT).then(usable), collect()]))
    .map((r) => (r.status === 'fulfilled' ? r.value : null));
  // Reddit's search always has his posts of the past month to return, so a
  // read that yields none of them failed, whatever its status said.
  const posts = mergePosts(searched || [], collected || []);
  return { ok: posts.length > 0, posts };
}

const storePath = (root) => path.join(root, 'analytics', 'weekly-analyst-posts.json');

function validStored(p) {
  return !!p && /^[a-z0-9]{4,16}$/.test(p.id || '') && typeof p.title === 'string' && typeof p.selftext === 'string' &&
    p.author === AUTHOR && Number.isSafeInteger(p.created_utc) && p.created_utc > 0 && typeof p.permalink === 'string';
}

/** Our private copy of his posts, [] when there is none. */
function loadPosts(root) {
  let file;
  try { file = JSON.parse(fs.readFileSync(storePath(root), 'utf8')); } catch { return []; }
  return Array.isArray(file?.posts) ? file.posts.filter(validStored) : [];
}

// Every line a parser reads: the show heading, the cost/fees/profit line and the
// recouped line. The commentary is their writing and we have no use for it.
const FIGURE_LINE_RE = /\*{3}|(?:Operating|Running)\s+Cost|Less[-\s]*Fees|Estimated\s+Profit|percentage\s+recouped/i;
const figureLines = (text) => String(text || '').split('\n').filter((line) => FIGURE_LINE_RE.test(line)).join('\n');

/** Replace the private copy whole; staged in .git so an interrupted write is never pushed. */
function savePosts(root, posts, now = Date.now(), check = checkPrivate) {
  const kept = posts.filter((p) => isRelevantPost(p) && now - p.created_utc * 1000 <= KEEP_DAYS * 86400_000)
    .map(({ id, title, selftext, created_utc, permalink, url }) => ({
      id, author: AUTHOR, subreddit: 'Broadway', title, selftext: figureLines(selftext), created_utc,
      permalink: permalink || new URL(url).pathname,
    })).filter(validStored);
  const data = JSON.stringify({ version: 1, posts: kept }) + '\n';
  if (Buffer.byteLength(data) > MAX_BYTES) throw new Error('Private post copy too large');
  check(root);
  const temp = path.join(root, '.git', 'weekly-analyst-posts.next');
  fs.mkdirSync(path.join(root, 'analytics'), { recursive: true });
  fs.writeFileSync(temp, data, { mode: 0o600 });
  fs.renameSync(temp, storePath(root));
  return kept.length;
}

module.exports = {
  AUTHOR, normalizeCollectedText, normalizeCollectedPost, mergePosts, readNewPosts, loadPosts, savePosts, runDatasetJob,
};
