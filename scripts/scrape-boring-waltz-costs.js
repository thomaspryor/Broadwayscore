#!/usr/bin/env node

/**
 * Scrape Weekly Operating Cost Data from u/Boring_Waltz_9545's Reddit Posts
 *
 * Fetches all Grosses Analysis and Post-Mortem posts, extracts
 * Weekly Operating Cost estimates per show, and stores them as
 * analystWeeklyCost in commercial.json, with date and source attribution.
 * The production nut and its reported provenance are preserved (BRO-9016).
 *
 * Reads his r/Broadway posts from the Arctic Shift archive of Reddit (free,
 * no key; draft-reddit-opening-posts.js reads it too). Reddit refuses CI
 * runners' unauthenticated requests, so the plain fetch this used before
 * failed every week from 2026-04 on, and the proxies in scripts/lib/reddit-api.js
 * are capped or refused. When the archive is down or has stopped collecting
 * (it was blocked in December 2026), his posts come from Bright Data's Reddit
 * dataset plus our own private copy (scripts/lib/analyst-posts.js, BRO-10135).
 * With no source at all the import is skipped with a warning. The separate
 * model refresh can still run.
 *
 * Usage:
 *   node scripts/scrape-boring-waltz-costs.js [--dry-run]
 */

const fs = require('fs');
const path = require('path');
const { isRelevantPost, extractCostsFromPost } = require('./lib/reddit-grosses');
const { isBroadwayCategory } = require('./lib/venue-classification');

const { matchTitleToShow, loadShows } = require('./lib/show-matching');
const { KNOWN_ALIASES: SHARED_ALIASES } = require('./lib/show-matching');
const { createCommercialWriteGuard } = require('./lib/commercial-write-guard');
const { fetchWithFallback } = require('./lib/reddit-api');
const { decideWaltzCostWrite, waltzCostPatch, isPlausibleWeeklyCost } = require('./lib/waltz-cost-gap-fill');
const { commercialRecordErrors } = require('./lib/commercial-record-checks');
const { hasHelpFlag } = require('./lib/cli-help');
const { waltzAnchor, appendWaltzAnchors, waltzJumpFlags, castEventsFor, shouldAlertNoAnchors } = require('./lib/waltz-cost-history');
const { buildFitRows, summarizeFit, recordFit, nextSourceState, missingWindowPosts } = require('./lib/waltz-model-fit');
const { fitWarning } = require('./lib/waltz-fit-outcome');
const { applyAnalystRecoupEstimates, runsNear, newestFigureInRun } = require('./lib/waltz-recoup-estimates');
const { archiveStatus, saveHistory } = require('./lib/waltz-observations');
const { readNewPosts, mergePosts, loadPosts, savePosts } = require('./lib/analyst-posts');

// Commercial-specific aliases (same as update-commercial-data.js)
const COMMERCIAL_ALIASES = {
  'hp cursed child': 'harry-potter',
  'hpatcc': 'harry-potter',
  'tlk': 'the-lion-king-1997',
  'bom': 'book-of-mormon',
  'dbh': 'death-becomes-her',
  'bvsc': 'buena-vista-social-club',
  'bttf': 'back-to-the-future',
  'wfe': 'water-for-elephants',
  'qov': 'queen-of-versailles',
  'poto': 'the-phantom-of-the-opera-1988',
  'deh': 'dear-evan-hansen-2016',
  'cfa': 'come-from-away-2017',
  'neil diamond musical': 'a-beautiful-noise-2022',
  'michael jackson musical': 'mj',
  'cabaret': 'cabaret-2024',
  'cabaret revival': 'cabaret-2024',
  'gypsy': 'gypsy-2024',
  'sunset boulevard': 'sunset-boulevard-2024',
  'sunset blvd': 'sunset-boulevard-2024',
  // A typo in nine of the 2025-26 posts.
  'two stranger (carry a cake across new york)': 'two-strangers',
  'giant musical': 'giant',
  "sondheim's old friends": 'stephen-sondheims-old-friends-2025',
  'a wonderful world': 'a-wonderful-world-the-louis-armstrong-musical-2024',
};

// ---------------------------------------------------------------------------
// CLI Arguments
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
// History preview of his whole archive with no cost writes (BRO-4989). Every
// run reads the whole archive now: a one-year window left every musical that
// closed more than a year ago without his weekly cost (14 shows, BRO-5600).
const BACKFILL = args.includes('--backfill');
// costHistory writes are opt-in until the shadow rollout turns them on in the
// workflow (BRO-4989: no commercial.json history writes before BRO-4985 lands).
// Without it the history is computed and reported as a preview.
const WRITE_HISTORY = args.includes('--record-history') && !DRY_RUN;
const CORE_CHECKOUT = '/tmp/core-data-checkout';
// Only the weekly workflow writes private research files to the full checkout.
const IS_LIVE_RUN = WRITE_HISTORY && process.env.GITHUB_ACTIONS === 'true' &&
  process.env.GITHUB_REPOSITORY?.toLowerCase() === 'thomaspryor/broadwayscore' &&
  process.env.GITHUB_WORKFLOW === 'Scrape Waltz Weekly Costs';
const USAGE = `Usage: node scripts/scrape-boring-waltz-costs.js [--dry-run] [--backfill] [--record-history]

Stores separate analyst weekly costs from u/Boring_Waltz_9545's r/Broadway
Grosses Analysis / Post-Mortem posts. The production nut is preserved.
With --record-history, every figure he posts is also appended to the show's
costHistory as a dated anchor (deduped by post id), so his series survives
the gap-fill; without it the history is previewed only.
The newest "Estimated percentage recouped" per show is stored on the record
(analystRecoupPct/AsOf/Url, scripts/lib/waltz-recoup-estimates.js, BRO-5502).
  --dry-run         print the changes, write nothing
  --backfill        history preview only: it never changes a current
                    weeklyRunningCost (every run reads his whole archive)
  --record-history  write costHistory anchors. The live weekly workflow also
                    saves dated recoupment estimates in private research history.`;

// ---------------------------------------------------------------------------
// Data Paths
// ---------------------------------------------------------------------------
const DATA_DIR = path.join(__dirname, '..', 'data');
const COMMERCIAL_CI_PATH = path.join(DATA_DIR, 'commercial.json');
const COMMERCIAL_LOCAL_PATH = path.join(
  process.env.HOME || '~',
  'broadway-scorecard-data',
  'commercial.json'
);

function getCommercialPath() {
  if (fs.existsSync(COMMERCIAL_CI_PATH)) return COMMERCIAL_CI_PATH;
  if (fs.existsSync(COMMERCIAL_LOCAL_PATH)) return COMMERCIAL_LOCAL_PATH;
  console.error('ERROR: commercial.json not found at either path');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Fetch His Posts: Arctic Shift archive first, Reddit as the fallback
// ---------------------------------------------------------------------------

const REDDIT_USER = 'Boring_Waltz_9545';
const ARCHIVE_SEARCH_URL = 'https://arctic-shift.photon-reddit.com/api/posts/search';
// Read his whole archive every run (BRO-5600): a 365-day window left musicals
// that closed earlier without his weekly cost. ~134 grosses posts since 2024-04.
const ARCHIVE_MAX_PAGES = 30;
// The alert window: a post this recent with no anchor landing means the parse broke.
const ALERT_WINDOW_DAYS = 8;

async function fetchArchivePage(params) {
  const url = `${ARCHIVE_SEARCH_URL}?${new URLSearchParams(params)}`;
  // The archive answers 422 "Timeout" on a slow query, often fine a few
  // seconds later: three attempts, 15s then 30s apart.
  for (let attempt = 1; ; attempt++) {
    let why;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'broadwayscorecard-waltz-costs/1.0' },
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
      });
      const body = await res.json().catch(() => null);
      // HTTP 206 is "ok" to fetch. A partial body or an explicit provider
      // error can still contain a plausible data array. Retry the whole page.
      if (res.status === 200 && !res.headers.has('content-range') && Array.isArray(body?.data) &&
          !body.error && (!body.errors || (Array.isArray(body.errors) && !body.errors.length)) &&
          !body.partial && body.success !== false) return body.data;
      // The archive's error body and network exception may contain arbitrary
      // text. Only local diagnostics belong in the public Actions log.
      why = !res.ok && Number.isInteger(res.status) ? `HTTP ${res.status}` : 'invalid response';
    } catch {
      why = 'request failed';
    }
    if (attempt >= 3) {
      console.warn(`  archive ${why}; attempts exhausted`);
      throw new Error('Archive page unavailable');
    }
    const wait = 15_000 * attempt;
    console.warn(`  archive ${why}; retrying in ${wait / 1000}s`);
    await new Promise(r => setTimeout(r, wait));
  }
}

async function fetchFromArchive() {
  const posts = [];
  const seen = new Set();
  let before = null;
  for (let page = 1; page <= ARCHIVE_MAX_PAGES; page++) {
    const params = { author: REDDIT_USER, subreddit: 'Broadway', limit: '100', sort: 'desc' };
    if (before) params.before = String(before);
    const batch = await fetchArchivePage(params);
    // 'before' is exclusive. Reject the entire import if an older page is
    // incomplete or repeated. No partial history reaches the model.
    if (batch.length > 100) throw new Error('Oversized archive page');
    for (const p of batch) {
      if (!p || typeof p.id !== 'string' || !/^[a-z0-9]{4,16}$/.test(p.id) || seen.has(p.id) ||
          typeof p.title !== 'string' || (p.selftext != null && typeof p.selftext !== 'string') ||
          typeof p.author !== 'string' || p.author.toLowerCase() !== REDDIT_USER.toLowerCase() ||
          typeof p.subreddit !== 'string' || p.subreddit.toLowerCase() !== 'broadway' ||
          !Number.isSafeInteger(p.created_utc) || p.created_utc <= 0 || p.created_utc * 1000 > Date.now() ||
          (before !== null && p.created_utc >= before)) throw new Error('Invalid archive page');
      // A reference to a different post must not overwrite this show's
      // attribution or cause the history to miss a correction.
      if (isRelevantPost(p)) {
        const ref = p.permalink ?? (typeof p.url === 'string' && p.url.startsWith('https://www.reddit.com/')
          ? p.url.slice('https://www.reddit.com'.length) : null);
        if (typeof ref !== 'string' ||
            /^\/r\/broadway\/comments\/([a-z0-9]{4,16})(?:\/[^/?#\\\s]*)?\/?$/i.exec(ref)?.[1] !== p.id) {
          throw new Error('Invalid archive attribution');
        }
      }
      seen.add(p.id);
    }
    console.log(`  Archive page ${page}: ${batch.length} posts`);
    posts.push(...batch);
    if (batch.length < 100) return posts;
    before = Math.min(...batch.map(p => p.created_utc));
  }
  throw new Error('Incomplete archive at page limit');
}

async function fetchJSON(url) {
  const json = await fetchWithFallback(url, 0, { allowRss: true });
  if (!json || typeof json !== 'object' || !json.data) {
    throw new Error(`Unexpected Reddit response for ${url}`);
  }
  return json;
}

async function fetchAllPosts() {
  console.log('Fetching his posts from the Arctic Shift archive...');
  try {
    const posts = await fetchFromArchive();
    if (posts.length > 0) {
      // Newest first: the extraction keeps the first estimate it sees per show.
      posts.sort((a, b) => b.created_utc - a.created_utc);
      const newest = new Date(posts[0].created_utc * 1000).toISOString().slice(0, 10);
      console.log(`Total posts fetched: ${posts.length} (newest ${newest})`);
      return { source: 'archive', posts };
    }
    console.log('  Archive returned no posts.');
    if (require('./lib/reddit-status').isRedditRetired()) return { source: 'empty', posts: [] };
  } catch {
    if (require('./lib/reddit-status').isRedditRetired()) return { source: 'unavailable', posts: [] };
  }
  console.log('  Using the enabled fallback.');
  return { source: 'fallback', posts: await fetchFromReddit() };
}

// A weekly post is due every Tuesday, so with none this recent the archive has
// stopped collecting, even if it still answers.
const ARCHIVE_FRESH_DAYS = 6.5;
const isWeekly = (p) => isRelevantPost(p) && /grosses/i.test(p.title);
const newestWeekly = (posts) => posts.filter(isWeekly).reduce((a, p) => Math.max(a, p.created_utc || 0), 0);

/**
 * The archive's posts, joined with our private copy and, when the archive is
 * down or behind, with a fresh read. No source going down can remove a post
 * an earlier run already saw.
 */
async function gatherPosts(commercial) {
  const first = await fetchAllPosts();
  if (first.source === 'fallback') return first;
  const stored = IS_LIVE_RUN ? loadPosts(CORE_CHECKOUT) : [];
  const known = [...stored, ...first.posts];
  const now = Date.now();
  // Once a week's post is held, the later runs that week pay for nothing.
  const behind = now - newestWeekly(known) * 1000 > ARCHIVE_FRESH_DAYS * 86400_000;
  const held = known.map((p) => p.id);
  const missing = missingWindowPosts(costAnchors(commercial), held, new Date(now).toISOString());
  let fresh = { ok: false, posts: [] };
  if ((behind || missing.length > MAX_MISSING_FIT_POSTS) && !DRY_RUN) {
    fresh = await readNewPosts({
      haveIds: held,
      wantIds: missing,
      serpQuery: (...args) => require('./lib/url-discovery').serpQuery(...args),
    });
    console.log(`  Second source: ${fresh.ok ? `${fresh.posts.length} posts` : 'unavailable'}; held from earlier runs: ${stored.length}`);
  }
  const posts = mergePosts(stored, fresh.posts, first.posts);
  if (IS_LIVE_RUN) {
    try { savePosts(CORE_CHECKOUT, posts); } catch { console.warn('::warning::Private copy of the weekly analyst posts was not saved.'); }
  }
  if (!first.posts.length && !fresh.ok) {
    if (!behind) console.log("  Archive down. This week's post is already held from an earlier run.");
    else if (first.source === 'unavailable') console.warn('::warning::Weekly analyst archive unavailable. Import skipped. Existing estimates retained.');
    return { source: first.source, posts: [], held: posts };
  }
  return { source: fresh.ok ? 'reader' : 'archive', posts, held: posts };
}

async function fetchFromReddit() {
  const baseUrl = `https://www.reddit.com/user/${REDDIT_USER}/submitted.json?limit=100`;
  const allPosts = [];

  // Page 1
  console.log('Fetching Reddit posts (page 1)...');
  const page1 = await fetchJSON(baseUrl);
  if (page1?.data?.children) {
    allPosts.push(...page1.data.children.map(c => c.data));
  }
  console.log(`  Page 1: ${page1?.data?.children?.length || 0} posts`);
  if (page1?.data?.children?.some(c => c.data?._viaRss)) {
    console.warn('  Reddit RSS route: max 25 recent posts, no page 2; \\~$ figures arrive unescaped (extra matches vs the JSON route)');
  }

  // Page 2 (if there's an "after" token)
  const after = page1?.data?.after;
  if (after) {
    console.log('Fetching Reddit posts (page 2)...');
    const page2 = await fetchJSON(`${baseUrl}&after=${after}`);
    if (page2?.data?.children) {
      allPosts.push(...page2.data.children.map(c => c.data));
    }
    console.log(`  Page 2: ${page2?.data?.children?.length || 0} posts`);
  }

  console.log(`Total posts fetched: ${allPosts.length}`);
  // Newest first, as from the archive.
  return allPosts.sort((a, b) => b.created_utc - a.created_utc);
}

// ---------------------------------------------------------------------------
// isRelevantPost and extractCostsFromPost (his ***Show*** headings and
// "Estimated Weekly Operating Cost: $850k/week" lines) live in
// scripts/lib/reddit-grosses.js, with tests.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Show Matching
// ---------------------------------------------------------------------------

function buildShowLookup(shows) {
  const allAliases = { ...SHARED_ALIASES, ...COMMERCIAL_ALIASES };
  return { shows, aliases: allAliases };
}

function matchShowName(showName, lookup) {
  const { shows, aliases } = lookup;

  // 1. Check commercial aliases first
  const lowerName = showName.toLowerCase().trim();
  if (aliases[lowerName]) {
    const slug = aliases[lowerName];
    const show = shows.find(s => s.id === slug || s.slug === slug);
    if (show) return show;
  }

  // 2. Use shared matchTitleToShow (handles normalization, slug matching, etc.)
  // matchTitleToShow returns { show, confidence }; the show is what callers read.
  const matched = matchTitleToShow(showName, shows, { market: 'broadway' });
  if (matched && matched.confidence === 'high') return matched.show;

  return null;
}

// Skip west-end, off-broadway, off-west-end — delegates to the shared
// scripts/-side predicate rather than reimplementing it (see #1471).
const isBroadwayShow = isBroadwayCategory;

// ---------------------------------------------------------------------------
// Model fit (BRO-5027): advisory, aggregates only, never blocks the cost run
// ---------------------------------------------------------------------------

const MODEL_FIT_PATH = path.join(DATA_DIR, 'audit', 'waltz-model-fit.json');

function updateFitFile(change) {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(MODEL_FIT_PATH, 'utf8')) || {}; } catch { /* first run */ }
  const { source, history } = change(file);
  fs.writeFileSync(MODEL_FIT_PATH, JSON.stringify({
    _meta: { source: 'scripts/scrape-boring-waltz-costs.js via scripts/lib/waltz-model-fit.js', note: 'Aggregates only. Our single-week profit at his posted cost vs his closed profit ranges.' },
    ...(source ? { source } : {}),
    history: history || [],
  }, null, 2) + '\n');
}

/** Record whether he can still be read, on every live run, an outage included. */
function writeSourceState(via, posts) {
  const newest = newestWeekly(posts);
  try {
    updateFitFile((file) => ({ ...file, source: nextSourceState(file.source, {
      via, newestPostAt: newest ? new Date(newest * 1000).toISOString() : null, now: new Date().toISOString(),
    }) }));
  } catch {
    console.warn('::warning::Weekly analyst source state not written.');
  }
}

const costAnchors = (commercial) => Object.values(commercial.shows || {}).flatMap((rec) => rec?.costHistory || []);

// A fit over part of the window is not comparable with the others. Two posts
// may be missing for good (deleted, or renamed past our matching).
const MAX_MISSING_FIT_POSTS = 2;
function missingFitPosts(commercial, posts) {
  return missingWindowPosts(costAnchors(commercial), posts.map((p) => p.id), new Date().toISOString()).length;
}

function writeModelFit(relevantPosts, lookup) {
  let stage = 'buildError';
  try {
    const rows = buildFitRows(relevantPosts, (name) => {
      const show = matchShowName(name, lookup);
      return isBroadwayShow(show) ? show : null;
    });
    stage = 'summaryError';
    const summary = summarizeFit(rows);
    if (!summary.asOf) return 'noRows';
    const line = `Model fit: ${rows.length} usable rows (${summary.overall.n} in the trailing window), overall ${summary.overall.suppressed ? 'suppressed' : summary.overall.insidePct + '% inside'} (to ${summary.asOf})`;
    if (DRY_RUN) { console.log(`${line} [dry run, not written]\n`); return 'preview'; }
    stage = 'writeError';
    updateFitFile((file) => ({ ...file, history: recordFit(file.history, summary) }));
    console.log(`${line}\n`);
    return 'written';
  } catch {
    return stage;
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (hasHelpFlag(args)) { console.log(USAGE); return; }
  console.log('=== Boring Waltz Weekly Cost Scraper ===');
  if (DRY_RUN) console.log('[DRY RUN MODE]\n');

  // Load data
  const commercialPath = getCommercialPath();
  console.log(`Commercial data: ${commercialPath}`);
  // Bound to the resolved CI-vs-local path (getCommercialPath()) rather than
  // the module's default-path singleton.
  const { loadCommercial, saveCommercial } = createCommercialWriteGuard(commercialPath);
  const commercial = loadCommercial();

  const shows = loadShows();
  const lookup = buildShowLookup(shows);

  // Fetch posts
  const { source, posts, held } = await gatherPosts(commercial);
  const relevantPosts = posts.filter(isRelevantPost);
  console.log(`Relevant posts (Grosses/Post-Mortem): ${relevantPosts.length}\n`);

  const matchCache = new Map();
  const match = name => {
    if (!matchCache.has(name)) matchCache.set(name, matchShowName(name, lookup));
    const show = matchCache.get(name);
    return show && isBroadwayShow(show) ? show : null;
  };
  if (source !== 'fallback') {
    const now = new Date().toISOString();
    if (archiveStatus(source, relevantPosts, now) === 'stale') {
      console.warn('::warning::Weekly analyst archive is stale. Last relevant publication is over 16 days old.');
    }
    // Capture the prior estimate before the importer replaces it. This is
    // advisory research in the private clone, never a commercial write.
    if (IS_LIVE_RUN) {
      try {
        saveHistory(CORE_CHECKOUT, { source, now, posts: relevantPosts, records: commercial.shows, match });
      } catch {
        console.warn('::warning::Weekly analyst history could not be verified. Check the private checkout.');
      }
    }
  }
  const outcome = source === 'unavailable' ? 'unavailable'
    : relevantPosts.length === 0 ? 'noPosts'
      : missingFitPosts(commercial, relevantPosts) > MAX_MISSING_FIT_POSTS ? 'partialWindow'
        : writeModelFit(relevantPosts, lookup);
  const warning = fitWarning(outcome, DRY_RUN);
  if (warning) console.warn(warning);
  if (IS_LIVE_RUN && held) writeSourceState(source, held);
  if (source === 'unavailable') return;
  if (relevantPosts.length === 0) {
    console.log('No relevant posts found. Exiting.');
    return;
  }

  // Posts are returned newest-first by Reddit.
  // Extract costs, keeping only the MOST RECENT estimate per show.
  const costByShow = new Map(); // showName → his figures, newest first: [{ cost, postTitle, postDate, permalink }]
  // Every plausible figure in every post, for costHistory (BRO-4989).
  const historyByName = []; // { showName, post, cost }

  for (const post of relevantPosts) {
    const postDate = post.created_utc ? new Date(post.created_utc * 1000).toISOString().slice(0, 10) : 'unknown';
    const entries = extractCostsFromPost(post.selftext);

    for (const entry of entries) {
      // A misread figure must not hide his older, valid one for the show.
      if (!isPlausibleWeeklyCost(entry.cost)) {
        console.log('  Ignored an implausible weekly cost.');
        continue;
      }
      historyByName.push({ showName: entry.showName, post, cost: entry.cost });
      if (!costByShow.has(entry.showName)) costByShow.set(entry.showName, []);
      costByShow.get(entry.showName).push({
        cost: entry.cost,
        postTitle: post.title,
        postDate,
        permalink: post.permalink,
      });
    }
  }

  console.log(`Unique shows with cost data: ${costByShow.size}\n`);

  // Match and update
  const stats = { matched: 0, updated: 0, added: 0, skipped: 0, unmatched: 0 };
  const changes = [];
  const skippedOther = []; // every other skip, with its reason
  const seenSlugs = new Set();

  for (const [showName, figures] of costByShow) {
    const show = matchShowName(showName, lookup);

    if (!show) {
      stats.unmatched++;
      continue;
    }

    const slug = show.slug || show.id;
    // Two spellings of one show ("Buena Vista Social Club" / "...Club-"):
    // costByShow is newest first, so the first one is his latest estimate.
    if (seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);

    if (!isBroadwayShow(show)) {
      stats.skipped++;
      skippedOther.push({ slug, reason: 'not a Broadway show' });
      continue;
    }
    // His whole archive is read, so the newest post naming a title can
    // predate or postdate this production's run.
    const data = newestFigureInRun(show, figures);
    if (!data) {
      stats.skipped++;
      skippedOther.push({ slug, reason: `none of his figures (newest ${figures[0].postDate}) is from this production's run` });
      continue;
    }

    stats.matched++;
    const existing = commercial.shows?.[slug];

    // We only update existing entries; decideWaltzCostWrite skips the rest.
    const decision = decideWaltzCostWrite(existing, data.cost);
    if (!decision.write) {
      stats.skipped++;
      skippedOther.push({ slug, reason: `${decision.reason}; his estimate $${data.cost.toLocaleString()}` });
      continue;
    }

    // A read that missed his newest post must not move the cost back in time.
    // The stored date stays put while his figure repeats, so the dated history
    // says when he last gave one.
    const lastGiven = (existing.costHistory || []).filter((a) => a.postId).map((a) => a.asOf)
      .concat(existing.analystWeeklyCostAsOf || []).sort().pop();
    if (lastGiven > data.postDate) {
      stats.skipped++;
      skippedOther.push({ slug, reason: 'a newer figure is already stored' });
      continue;
    }

    const patch = waltzCostPatch(existing, data);
    const errors = commercialRecordErrors(slug, { ...existing, ...patch }, { showRecord: show, allRecords: commercial.shows });
    if (errors.length) {
      stats.skipped++;
      skippedOther.push({ slug, reason: `refused by the record checks: ${errors.join('; ')}` });
      continue;
    }

    const action = existing.analystWeeklyCost == null ? 'add' : 'update';
    changes.push({
      slug,
      showName,
      action,
      oldCost: existing.analystWeeklyCost,
      oldMethod: existing.costMethodology || null,
      newCost: data.cost,
      reason: decision.reason,
      postDate: data.postDate,
    });
    if (action === 'add') stats.added++;
    else stats.updated++;
    // A backfill reads years-old posts: their figures go to cost history
    // only, never into the current weeklyRunningCost (BRO-4989 review).
    if (!DRY_RUN && !BACKFILL) Object.assign(existing, patch);
  }

  // --- costHistory: every figure he posted, as a dated anchor ---
  const historyItems = [];
  for (const { showName, post, cost } of historyByName) {
    const show = match(showName);
    if (!show) continue;
    if (post.created_utc && !runsNear(show, new Date(post.created_utc * 1000).toISOString().slice(0, 10))) continue;
    historyItems.push({ slug: show.slug || show.id, anchor: waltzAnchor(post, cost) });
  }
  // The gap-fill above may have patched records in place (not in dry-run);
  // anchors go onto the same objects.
  const costSeeds = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'cost-anchor-seeds.json'), 'utf8')).anchors || {};
  const showsBySlug = Object.fromEntries(shows.map((s) => [s.slug || s.id, s]));
  const history = appendWaltzAnchors(commercial.shows, historyItems, { apply: WRITE_HISTORY, seeds: costSeeds, showsBySlug });
  console.log('\n=== Cost history (every dated figure) ===');
  console.log(`Figures read: ${historyItems.length} | anchors ${WRITE_HISTORY ? "added" : "that would be added (preview)"}: ${history.added} | already stored: ${history.duplicates} | refused: ${history.refused.length} | no commercial record: ${history.noRecord.length}`);
  for (const r of history.refused.slice(0, 10)) console.log(`  REFUSED ${r.slug}: ${r.errors.join('; ')}`);
  if (history.noRecord.length) console.log(`  No commercial record (anchors not stored): ${history.noRecord.join(', ')}`);

  // --- The analyst's "Estimated percentage recouped", newest per show (BRO-5502) ---
  const recoup = applyAnalystRecoupEstimates(commercial.shows, relevantPosts, match, { apply: !DRY_RUN });
  console.log('\n=== Estimated % recouped (analyst figure, newest per show) ===');
  console.log(`${DRY_RUN ? 'Would update' : 'Updated'}: ${recoup.updated.length} | no commercial record: ${recoup.noRecord.length}`);
  for (const u of recoup.updated) console.log(`  ${u.slug}: ${u.from ? u.from.join('-') : 'none'} -> ${u.to.join('-')}% (${u.asOf})`);
  if (recoup.noRecord.length) console.log(`  No commercial record: ${recoup.noRecord.join(', ')}`);

  // Single-week jumps >15% in his series with no cast change near them may be
  // a change in his method rather than in the show's costs.
  let castChanges = null;
  try { castChanges = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'cast-changes.json'), 'utf8')); } catch { /* optional */ }
  const jumpSlugs = new Set(historyItems.map((i) => i.slug));
  const unexplained = [];
  for (const slug of jumpSlugs) {
    const rec = commercial.shows?.[slug];
    const series = !WRITE_HISTORY
      ? [...(rec?.costHistory || []), ...historyItems.filter((i) => i.slug === slug).map((i) => i.anchor)]
      : rec?.costHistory;
    for (const f of waltzJumpFlags(series, castEventsFor(castChanges, slug))) {
      if (!f.reason) unexplained.push({ slug, ...f });
    }
  }
  if (unexplained.length) {
    console.log(`\n--- Unexplained week-over-week jumps >15% in his figures (${unexplained.length}) ---`);
    for (const f of unexplained.slice(0, 25)) {
      console.log(`  JUMP   ${f.slug}: $${f.fromAmount.toLocaleString()} (${f.from}) -> $${f.toAmount.toLocaleString()} (${f.to}), ${f.pct > 0 ? '+' : ''}${f.pct}%`);
    }
  }

  // Weekly alert: he posted, yet nothing landed (and nothing was already
  // stored). That means the parse or the matching broke.
  const windowStart = Date.now() / 1000 - ALERT_WINDOW_DAYS * 86400;
  const relevantPostsInWindow = relevantPosts.filter((p) => (p.created_utc || 0) >= windowStart).length;
  // A recent figure "landed" when its record now holds an anchor for its post
  // (added this run, or already stored by an earlier one).
  let recentStored = 0;
  for (const it of historyItems) {
    if (Date.parse(it.anchor.asOf) / 1000 < windowStart - 86400) continue;
    const rec = commercial.shows?.[it.slug];
    const stored = !WRITE_HISTORY
      ? !!rec && !history.refused.some((r) => r.slug === it.slug)
      : (rec?.costHistory || []).some((a) => a.postId && a.postId === it.anchor.postId);
    if (stored) recentStored++;
  }
  const recentHistory = { added: recentStored, duplicates: 0 };
  const alertNoAnchors = shouldAlertNoAnchors({ relevantPostsInWindow, ...recentHistory });

  // Print summary
  console.log('\n=== Summary ===');
  console.log(`Matched: ${stats.matched}`);
  console.log(`Replaced an estimate: ${stats.updated}`);
  console.log(`Added (no prior analyst cost): ${stats.added}`);
  console.log(`Skipped (unchanged analyst cost or no commercial record): ${stats.skipped}`);
  console.log(`Unmatched: ${stats.unmatched}`);

  if (changes.length > 0) {
    console.log('\n--- Changes ---');
    for (const c of changes) {
      if (c.action === 'update') {
        console.log(`  UPDATE ${c.slug}: $${c.oldCost.toLocaleString()} (${c.oldMethod}) -> $${c.newCost.toLocaleString()} (${c.reason}, from ${c.postDate})`);
      } else {
        console.log(`  ADD    ${c.slug}: $${c.newCost.toLocaleString()} (from ${c.postDate})`);
      }
    }
  }



  if (skippedOther.length > 0) {
    console.log('\n--- Skipped ---');
    for (const s of skippedOther) {
      console.log(`  SKIP   ${s.slug}: ${s.reason}`);
    }
  }

  // Write
  const costWrites = BACKFILL ? 0 : changes.length;
  if (!DRY_RUN && (costWrites > 0 || (WRITE_HISTORY && history.added > 0) || recoup.updated.length > 0)) {
    commercial._meta.lastUpdated = new Date().toISOString().slice(0, 10);
    saveCommercial(commercial);
    console.log(`\nWrote ${costWrites} cost changes, ${WRITE_HISTORY ? history.added : 0} cost-history anchors and ${recoup.updated.length} recouped estimates to ${commercialPath}`);
  } else if (DRY_RUN && changes.length > 0) {
    console.log('\n[DRY RUN] No files written.');
  } else {
    console.log('\nNo changes needed.');
  }

  if (alertNoAnchors) {
    // Written after the save so the gap-fill's changes still land. A
    // workflow step can fail the run on this marker file (not wired yet:
    // scrape-waltz-costs.yml gains it with the BRO-4989 workflow change).
    const msg = `He posted ${relevantPostsInWindow} Grosses/Post-Mortem post(s) in the last ${ALERT_WINDOW_DAYS} days but no cost-history anchor landed from them`;
    console.log(`\n::warning::${msg}`);
    if (process.env.WALTZ_ALERT_FILE) fs.writeFileSync(process.env.WALTZ_ALERT_FILE, msg + '\n');
  }
}

main().catch(() => {
  console.error('Weekly analyst import failed. Check the input and the commercial record guards.');
  process.exit(1);
});
