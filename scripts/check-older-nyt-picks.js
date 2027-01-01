#!/usr/bin/env node
'use strict';
/**
 * Read older NYT review pages once each for the "Critic's Pick" label above
 * their headline (BRO-10461, reader report #1272). Adds picks to
 * data/nyt-critics-picks.json and keeps every verdict in
 * data/audit/nyt-pick-page-checks.json.
 *
 *   node scripts/check-older-nyt-picks.js --limit=20 [--time-budget-min=10] [--dry-run]
 *   node scripts/check-older-nyt-picks.js --url=<nyt link> [--url=...] --explain --dry-run
 *
 * Pages are read through Browserbase, many per session, because it bills by
 * browser time and a session per page would use up the day's session allowance.
 * After MAX_CONSECUTIVE_FAILS unreadable pages, or any left at the end of a
 * run, it reads a page known to work:
 * if that fails too, NYT is blocking us, so it stops without counting the
 * failures against those links; if it reads, they are dead links and count.
 */
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help');
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');
const { readShowReviews } = require('./lib/nyt-pick-refresh-needed');
const { listShowDirs } = require('./lib/list-show-dirs');
const { articlePath, articlesToCheck, recordOutcome } = require('./lib/nyt-older-pick-check');
const { isCriticsPickPage, reviewBoxItems, looksLikeArticlePage } = require('./lib/nyt-review-page-pick');

const ROOT = path.join(__dirname, '..');
const PICKS_PATH = path.join(ROOT, 'data', 'nyt-critics-picks.json');
const LEDGER_PATH = path.join(ROOT, 'data', 'audit', 'nyt-pick-page-checks.json');
const PAGES_PER_SESSION = 40;
const MAX_CONSECUTIVE_FAILS = 5;
const CANARY_URL = 'https://www.nytimes.com/2022/11/10/theater/kimberly-akimbo-review.html';
const PAGE_GAP_MS = 1500;
const MIN_REMAINING_MS = 90 * 1000;

const readJson = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** One Browserbase browser, replaced every PAGES_PER_SESSION pages or after a failed read. */
function createReader(env = process.env) {
  let browser = null; let page = null; let used = 0;
  async function close() {
    const b = browser; browser = null; page = null; used = 0;
    if (b) await b.close().catch(() => {});
  }
  async function open(url) {
    const { chromium } = require('playwright');
    const { createBbSession } = require('./lib/browserbase-session');
    const session = await createBbSession({
      apiKey: env.BROWSERBASE_API_KEY, projectId: env.BROWSERBASE_PROJECT_ID,
      caller: 'check-older-nyt-picks.js', purpose: "NYT Critic's Pick label check, older reviews",
      host: 'www.nytimes.com', url, category: 'review-text',
      body: { timeout: 900, browserSettings: { solveCaptchas: true, blockAds: true } },
    });
    browser = await chromium.connectOverCDP(session.connectUrl);
    const context = browser.contexts()[0] || await browser.newContext();
    page = context.pages()[0] || await context.newPage();
    // Only the HTML is needed.
    await page.route('**/*', r => (['image', 'media', 'font'].includes(r.request().resourceType()) ? r.abort() : r.continue())).catch(() => {});
  }
  async function read(url) {
    if (used >= PAGES_PER_SESSION) await close();
    try {
      if (!page) await open(url);
      used++;
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForSelector('[data-testid="headline"]', { timeout: 12000 }).catch(() => {});
      return await page.content();
    } catch (err) {
      await close();
      throw err;
    }
  }
  return { read, close };
}

/** Short text around the headline and each mention of the label, to see why a page was judged as it was. */
function explain(html) {
  const strip = (s) => s.replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]*>/g, ' | ').replace(/[\s|]+\|/g, ' |').replace(/\s+/g, ' ').trim();
  const h = html.indexOf('data-testid="headline"');
  const mentions = [...html.matchAll(/critic(?:s)?(?:&#x27;|&rsquo;|[’'‘])?s?.pick/gi)].slice(0, 6).map(m => html.slice(Math.max(0, m.index - 90), m.index + 50).replace(/\s+/g, ' '));
  return { length: html.length, box: reviewBoxItems(html), title: (/<title[^>]*>([^<]*)/.exec(html) || [])[1] || '', aroundHeadline: h < 0 ? null : strip(html.slice(Math.max(0, h - 900), h + 250)).slice(-200), mentions: mentions.slice(0, 3) };
}

/**
 * 'pick'; 'no' (the review box says it is not one); 'silent' (an old page with
 * no box and no label, which proves nothing either way); 'unclear' (the label is
 * somewhere we do not trust, or a roundup names several shows and only some are
 * picks); null when the page is not the article.
 */
function judge(html, url) {
  if (!looksLikeArticlePage(html, url)) return null;
  if (isCriticsPickPage(html)) return 'pick';
  const items = reviewBoxItems(html);
  const text = html.replace(/[‘’ʼ]|&#x27;|&#39;|&#8217;|&rsquo;|&apos;/gi, "'");
  if (items.some(i => i.isPick) || /critic's pick(?!s)|nyt critics' pick|col\W{1,6}criticspick/i.test(text)) return 'unclear';
  return items.length ? 'no' : 'silent';
}

/**
 * Read and judge each article. `onOutcome(article, verdict)` runs after every
 * page, so a stopped run keeps what it learned.
 */
async function checkArticles({ todo, read, onOutcome, canStart = () => true, gapMs = PAGE_GAP_MS, canary = CANARY_URL, onPage = () => {} }) {
  const counts = { pick: 0, no: 0, silent: 0, unclear: 0, failed: 0, blocked: false };
  let pendingFails = [];
  // Before failures count against their links, a page known to work must read.
  const settleFails = async () => {
    if (!pendingFails.length) return;
    if (!(await read(canary).then(h => looksLikeArticlePage(h, canary), () => false))) { counts.blocked = true; return; }
    pendingFails.forEach(a => onOutcome(a, null));
    pendingFails = [];
  };
  for (const article of todo) {
    if (!canStart()) break;
    let verdict = null;
    try {
      const html = await read(article.fetchUrl);
      onPage(article, html);
      verdict = judge(html, article.fetchUrl);
      if (!verdict) console.warn(`  ! ${article.fetchUrl}: not the article page`);
    } catch (err) {
      if (err && err.bbNoSession) { console.warn(`  stopping: ${err.message}`); counts.blocked = true; break; }
      console.warn(`  ! ${article.fetchUrl}: ${String(err && err.message).split('\n')[0]}`);
    }
    if (verdict) {
      // A readable page shows the failures before it were those links' own.
      pendingFails.forEach(a => onOutcome(a, null));
      pendingFails = [];
      counts[verdict]++;
      onOutcome(article, verdict);
      console.log(`  ${{ pick: '+ PICK', no: '- no', silent: '. silent', unclear: '? unclear' }[verdict]} ${article.fetchUrl}`);
    } else {
      counts.failed++;
      pendingFails.push(article);
      if (pendingFails.length >= MAX_CONSECUTIVE_FAILS) {
        await settleFails();
        if (counts.blocked) break;
      }
    }
    if (gapMs) await sleep(gapMs);
  }
  if (!counts.blocked) await settleFails();
  return counts;
}

function listNyt(dir = path.join(ROOT, 'data', 'review-texts')) {
  return listShowDirs(dir, { silent: true }).map(showId => ({ showId, reviews: readShowReviews(dir, showId, 'nytimes') }));
}

async function main(argv = process.argv.slice(2)) {
  if (hasHelpFlag(argv)) { console.log('Usage: check-older-nyt-picks.js [--limit=20] [--time-budget-min=N] [--dry-run] | --url=<nyt link>... --dry-run [--explain]'); return; }
  const arg = (n) => (argv.find(a => a.startsWith(`--${n}=`)) || '').slice(n.length + 3);
  const dryRun = argv.includes('--dry-run');
  const limit = Number(arg('limit')) || 20;
  const urls = argv.filter(a => a.startsWith('--url=')).map(a => a.slice(6));
  const picks = readJson(PICKS_PATH, null);
  if (!picks || !Array.isArray(picks.urls)) throw new Error(`${PICKS_PATH} is missing or unreadable`);
  let ledger = readJson(LEDGER_PATH, {});
  const shows = listNyt();
  if (!shows.some(s => s.reviews.length)) throw new Error('read no NYT reviews; is data/review-texts checked out?');
  const all = articlesToCheck({ shows, pickUrls: urls.length ? [] : picks.urls, ledger: urls.length ? {} : ledger, excluded: (picks._meta && picks._meta.notPicks) || [] });
  const wanted = new Set(urls.map(articlePath));
  if (urls.length && !dryRun) throw new Error('--url is for looking at pages; use it with --dry-run');
  const unknown = urls.filter(u => !all.todo.some(a => a.key === articlePath(u)));
  if (unknown.length) throw new Error(`not a dated NYT review on file: ${unknown.join(' ')}`);
  const todo = (urls.length ? all.todo.filter(a => wanted.has(a.key)) : all.todo).slice(0, limit);
  console.log(`${all.todo.length} older NYT review(s) never checked, ${all.uncheckable.length} with a link we cannot check; reading ${todo.length}`);
  const budget = createRunBudget(parseTimeBudgetMin(argv));
  const reader = createReader();
  const found = new Set([...picks.urls, ...(urls.length ? [] : all.restore)]);
  if (!urls.length) all.restore.forEach(u => console.log(`  + (already proven, was missing from the list) ${u}`));
  const save = () => {
    if (dryRun) return;
    fs.writeFileSync(LEDGER_PATH, JSON.stringify(Object.fromEntries(Object.entries(ledger).sort(([a], [b]) => (a < b ? -1 : 1))), null, 1) + '\n');
    if (found.size !== picks.urls.length) {
      const list = [...found].sort();
      fs.writeFileSync(PICKS_PATH, JSON.stringify({ ...picks, _meta: { ...picks._meta, count: list.length }, urls: list }, null, 2) + '\n');
    }
  };
  if (found.size !== picks.urls.length) save();
  let counts;
  try {
    counts = await checkArticles({
      todo, read: reader.read, canStart: () => budget.canStartItem(MIN_REMAINING_MS),
      onPage: (a, html) => { if (argv.includes('--explain')) console.log(JSON.stringify({ key: a.key, ...explain(html) }, null, 1)); },
      onOutcome: (a, verdict) => {
        ledger = recordOutcome(ledger, a.key, verdict);
        if (verdict === 'pick') a.stored.forEach(u => found.add(u));
        save();
      },
    });
  } finally {
    await reader.close();
  }
  const read = counts.pick + counts.no + counts.silent + counts.unclear;
  console.log(`${dryRun ? '[DRY RUN] ' : ''}Read ${read}: ${counts.pick} pick(s), ${counts.no} not, ${counts.silent} silent, ${counts.unclear} unclear; ${counts.failed} unreadable; ${all.todo.length - read} left`);
  if (counts.blocked) { console.error('::error::Stopped early: NYT pages could not be read (blocked or session cap).'); process.exitCode = 1; }
}

module.exports = { checkArticles, judge, MAX_CONSECUTIVE_FAILS };
if (require.main === module) main().catch(err => { console.error('Fatal:', err); process.exit(1); });
