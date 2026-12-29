#!/usr/bin/env node
/**
 * collect-talkinbroadway-index.js — read Talkin' Broadway's own index pages once a
 * day, so a review is never invisible just because we found no forum post or SERP
 * hit for it (BRO-5679).
 *
 * talkinbroadway.com sits behind a Cloudflare managed challenge that Bright Data,
 * ScrapingBee and headless Playwright cannot pass from CI. A Browserbase session
 * with solveCaptchas can (probe verified 2026-10-19: 6/6 pages, incl. both index
 * pages and the Off Broadway archive). One session loads the index pages and every
 * review page we are missing; the HTML goes to ingest-review-from-url.js
 * (--html-file) so the write path is the same one every other URL ingest uses.
 *
 * Writes: this script never writes a review file. ingest-review-from-url.js does, through
 * review-file-writer (createOrMergeReviewFile, Guard A); the only files written here are
 * temp HTML handed to it.
 *
 * Spend: one Browserbase session per run, held to the caller allowance in
 * scripts/lib/browserbase-caps.js (8/day, expires 2027-01-19; a warning card is filed 14 days ahead).
 *
 * Usage:
 *   node scripts/collect-talkinbroadway-index.js [--dry-run]
 *     [--window-days=400] [--max-pages=12] [--data-dir=PATH]
 *   --dry-run      list what is missing, fetch nothing but the index pages, write nothing
 *   --show=ID --only-url=URL   (BRO-7262) skip the index crawl and read one review page
 *                  (any section, e.g. a regional page the index lists never reach) through
 *                  the same Browserbase session, with the same title/date/critic checks.
 */
'use strict';

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
// Labels every ingest-review-from-url.js run this script starts (BRO-6588).
process.env.INGEST_CALLER = process.env.INGEST_CALLER || 'collect-talkinbroadway-index';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help.js');
const {
  BASE, extractReviewLinks, isReviewHref, normalizeTbUrl, titleFromPageTitle, planCollection, heldKey,
  pickCriticForShow, pageTitleMatchesShow, bylineDate, reviewDateFitsShow, resolveAgainst, holdsReview,
} = require('./lib/talkinbroadway-index');
const { readBrowserPage } = require('./lib/browser-read-page');

const USAGE = 'Usage: node scripts/collect-talkinbroadway-index.js [--dry-run] [--window-days=N] [--max-pages=N] [--data-dir=PATH] [--show=ID --only-url=URL]';
const args = process.argv.slice(2);
if (hasHelpFlag(args)) { console.log(USAGE); process.exit(0); }

const getArg = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.split('=').slice(1).join('=') : null; };
const dryRun = args.includes('--dry-run');
const onlyUrl = getArg('only-url');
const onlyShow = getArg('show');
if (!!onlyUrl !== !!onlyShow) { console.error('--only-url and --show go together'); process.exit(2); }
if (onlyUrl && !/^https:\/\/www\.talkinbroadway\.com\/page\/.+\.html$/.test(onlyUrl)) {
  console.error(`--only-url must be a https://www.talkinbroadway.com/page/...html review page: ${onlyUrl}`); process.exit(2);
}
const windowDays = parseInt(getArg('window-days'), 10) || 400;
const maxPages = parseInt(getArg('max-pages'), 10) || 12;
const reviewTextsDir = getArg('data-dir') || path.join(__dirname, '..', 'data', 'review-texts');
const showsPath = path.join(__dirname, '..', 'data', 'shows.json');

// The index pages (world/index, ob/index) show only the newest review and link to no others;
// the "past reviews" pages list every review as "<title> - M/D/YY". A review shows on the
// past page once it is no longer the newest.
const LIST_PAGES = [`${BASE}/page/world/past.html`, `${BASE}/page/ob/past.html`];

/** showIds that already hold a usable talkinbroadway review. */
function loadHeldKeys() {
  const held = new Set();
  if (!fs.existsSync(reviewTextsDir)) return held;
  for (const showId of fs.readdirSync(reviewTextsDir)) {
    const dir = path.join(reviewTextsDir, showId);
    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!f.startsWith('talkinbroadway--') || !f.endsWith('.json')) continue;
      try {
        const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (holdsReview(d)) held.add(heldKey(showId));
      } catch { /* unreadable file: not held */ }
    }
  }
  return held;
}

async function readPage(page, url) {
  const r = await readBrowserPage(page, url);
  if (r.challenge || r.text.length < 500) {
    throw new Error(`challenge or empty page at ${url}`);
  }
  // List pages use relative hrefs ("Bug.html"); resolve them against the page they came from.
  const anchors = r.anchors.map((a) => ({ href: resolveAgainst(url, a.href), text: a.text })).filter((a) => a.href);
  return { title: r.title, text: r.text, anchors, html: r.html, canonical: r.canonical };
}

/** Print the text around a page's byline, raw and tag-stripped, so a new byline shape can be taught (BRO-7262). */
function logBylineContext(html) {
  const raw = String(html || '');
  const flat = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  const hits = [...flat.matchAll(/.{0,60}(?:review by|reviewed by|\b20\d\d\b).{0,60}/gi)].slice(0, 6).map((m) => m[0].trim());
  console.log(`    byline context: ${JSON.stringify(hits)}`);
  const rawHits = [...raw.matchAll(/.{0,80}review(?:ed)?\s+by.{0,160}/gis)].slice(0, 3).map((m) => m[0].replace(/\s+/g, ' '));
  console.log(`    byline html: ${JSON.stringify(rawHits)}`);
}

/** BRO-9655: merge this run's unmatched list entries into data/audit/tb-unmatched-index.json (rolling window). */
function recordUnmatched(entries, skipped, listPagesRead) {
  const idx = require('./lib/tb-unmatched-index');
  const file = path.join(__dirname, '..', idx.FILE_REL);
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
  const { doc, fresh, undated, why } = idx.planWrite(prev, entries, skipped, listPagesRead, { now: new Date() });
  if (!doc) { console.log(`unmatched index: ${why}; file left alone`); return; }
  const forceWrite = process.env.TB_UNMATCHED_WRITE === '1';
  console.log(`unmatched index: ${fresh.length} dated unmatched list entries this run (${undated} undated Broadway links not kept), ${doc.entries.length} in the rolling file${dryRun && !forceWrite ? ' (dry run: not written)' : ''}`);
  if (dryRun && !forceWrite) return; // TB_UNMATCHED_WRITE=1 writes the file even in a dry run (verification only)
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(doc, null, 1) + '\n');
}

async function main() {
  const apiKey = process.env.BROWSERBASE_API_KEY;
  const projectId = process.env.BROWSERBASE_PROJECT_ID;
  if (!apiKey || !projectId) {
    console.log('no BROWSERBASE_API_KEY / BROWSERBASE_PROJECT_ID in this environment; nothing to collect');
    process.exit(2);
  }
  const rawShows = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
  const shows = Array.isArray(rawShows) ? rawShows : rawShows.shows;
  const held = loadHeldKeys();
  // An empty or missing corpus would read as "everything is missing"; never ingest on that.
  if (!dryRun && held.size < 50) {
    console.log(`only ${held.size} talkinbroadway files visible in ${reviewTextsDir}; refusing to ingest without the review-texts checkout`);
    process.exit(2);
  }
  console.log(`held talkinbroadway files in corpus: ${held.size}`);

  const { chromium } = require('playwright');
  const { createBbSession } = require('./lib/browserbase-session');
  if (onlyUrl) {
    // Settle what can be settled before a paid session opens (BRO-7262).
    if (!shows.some((x) => x.id === onlyShow)) { console.error(`unknown show ${onlyShow}`); process.exit(2); }
    if (held.has(heldKey(onlyShow))) {
      console.log(`${onlyShow} already counts as holding a talkinbroadway review (a flagged wrongShow/wrongProduction file counts too); nothing to fetch`);
      process.exit(0);
    }
    if (dryRun) { console.log(`dry run: would read ${onlyUrl} for ${onlyShow}; no session opened`); process.exit(0); }
  }
  let session;
  try {
    session = await createBbSession({
      caller: 'collect-talkinbroadway-index.js',
      purpose: 'Talkin Broadway daily index collector',
      host: 'talkinbroadway.com',
      category: 'discovery',
      body: { timeout: 900, browserSettings: { solveCaptchas: true } },
    });
  } catch (e) {
    // A refused session (cap, allowance, kill switch) is a normal skip, not a failure.
    console.log(`no session: ${e.message}`);
    process.exit(0);
  }
  const browser = await chromium.connectOverCDP(session.connectUrl);
  const context = browser.contexts()[0] || await browser.newContext();
  const page = await context.newPage();

  let failures = 0;
  let listPagesRead = 0; // list pages that returned review links (BRO-9655: only a real read may prune the unmatched file)
  try {
    // 1. Index pages -> review links. The index page itself is the newest review.
    const entries = [];
    for (const url of (onlyUrl ? [] : LIST_PAGES)) {
      try {
        const r = await readPage(page, url);
        const links = extractReviewLinks(r.anchors);
        // An index page is itself the newest review. File it only under its own canonical
        // review URL; never under index.html, which shows a different review tomorrow.
        const own = titleFromPageTitle(r.title);
        if (own && isReviewHref(r.canonical)) entries.push({ url: normalizeTbUrl(r.canonical), title: own });
        const section = url.includes('/page/world/') ? 'world' : 'ob';
        if (links.length) listPagesRead++;
        links.forEach((l, rank) => entries.push({ url: l.url, title: l.text, date: l.date, section, rank }));
        // Self-report links that look like dated reviews ("<title> - M/D/YY") but were not accepted
        // as review pages, so a change in TB's URL shapes shows up here instead of as silence.
        const accepted = new Set(links.map((l) => l.url));
        const rejected = r.anchors.filter((a) => /\d{1,2}\/\d{1,2}\/\d{2,4}\s*$/.test(a.text || '') && !accepted.has(normalizeTbUrl(a.href)));
        if (rejected.length) {
          console.log(`index ${url}: ${rejected.length} dated links not accepted as reviews; first 25:`);
          for (const a of rejected.slice(0, 25)) console.log(`   REJECTED ${a.href} | ${a.text}`);
        }
        console.log(`index ${url}: ${links.length} review links${own ? `, page is "${own}" (canonical ${r.canonical || 'none'})` : ''}`);
        if (dryRun) for (const l of links.slice(0, 80)) console.log(`   ${l.url} | ${l.text}`);
      } catch (e) {
        failures++;
        console.log(`index ${url} failed: ${e.message}`);
      }
    }

    // 1b. BRO-8209 follow-up: two shows holding one dated page is resolved from this same index read
    // (no extra session). --dry-run reports only.
    if (!onlyUrl) require('./lib/tb-dated-collision').resolveTbDatedCollisions({ entries, shows, reviewTextsDir, dryRun });

    // 2. What are we missing?
    let { toFetch, skipped } = planCollection(entries, shows, held, { now: new Date(), windowDays });
    if (onlyUrl) {
      const show = shows.find((x) => x.id === onlyShow);
      toFetch = [{
        showId: show.id, title: show.title, url: normalizeTbUrl(onlyUrl), openingDate: show.openingDate, verifyPageDate: false, // regional pages carry no byline date; a date that is present is still checked
      }];
      skipped = [];
    }
    // BRO-9655: keep the list entries that matched no tracked show (titles and URLs, never text) for the weekly census.
    // Same pages already read above: no extra session, page or cost. A dry run reports the count and writes nothing.
    if (!onlyUrl) recordUnmatched(entries, skipped, listPagesRead);
    const why = {};
    for (const s of skipped) why[s.why] = (why[s.why] || 0) + 1;
    console.log(`\nmissing reviews: ${toFetch.length}; skipped: ${JSON.stringify(why)}`);
    for (const t of toFetch) console.log(`  MISSING ${t.showId} | ${t.title} | ${t.url}`);
    if (dryRun || !toFetch.length) return;

    // 3. Fetch and ingest each missing review page.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-collect-'));
    let ingested = 0;
    for (const t of toFetch.slice(0, maxPages)) {
      try {
        const r = await readPage(page, t.url);
        // The page must be about this show, and the critic must be the one who reviewed it.
        if (!pageTitleMatchesShow(r.title, t.title)) {
          console.log(`  ${t.showId} skipped: page title "${r.title.slice(0, 80)}" is not "${t.title}"`);
          continue;
        }
        const pageDate = bylineDate(r.html);
        if (pageDate ? !reviewDateFitsShow(pageDate, { openingDate: t.openingDate }) : t.verifyPageDate) {
          console.log(`  ${t.showId} skipped: page byline date ${pageDate || 'missing'} does not fit the opening ${t.openingDate} (${t.url})`);
          // Say what the page's byline looks like so a new page shape can be taught to bylineDate (BRO-7262).
          if (!pageDate) logBylineContext(r.html);
          continue;
        }
        const picked = pickCriticForShow(r.html, t.title);
        if (picked.skip) {
          console.log(`  ${t.showId} skipped: ${picked.skip} (${t.url}); needs a person`);
          // A no-byline skip is a page shape bylineSections does not know yet: print it (BRO-7262).
          if (picked.skip === 'no-byline') logBylineContext(r.html);
          continue;
        }
        const critic = picked.critic;
        const htmlFile = path.join(tmpDir, `${t.showId}.html`);
        fs.writeFileSync(htmlFile, r.html);
        const ingestArgs = [
          path.join(__dirname, 'ingest-review-from-url.js'),
          `--show=${t.showId}`, `--url=${t.url}`, '--outlet=talkinbroadway',
          `--html-file=${htmlFile}`, `--data-dir=${reviewTextsDir}`, '--land',
        ];
        if (critic) ingestArgs.push(`--critic=${critic}`);
        const out = execFileSync('node', ingestArgs, { encoding: 'utf8', timeout: 240000 });
        console.log(`  ingested ${t.showId} (${critic || 'critic unknown'}): ${out.trim().split('\n').slice(-1)[0]}`);
        ingested++;
      } catch (e) {
        failures++;
        console.log(`  ${t.showId} failed: ${String((e.stdout || '') + (e.stderr || e.message)).trim().split('\n').slice(-2).join(' | ').slice(0, 300)}`);
      }
    }
    console.log(`\nDone. ${ingested} ingested, ${failures} failed.`);
  } finally {
    await browser.close().catch(() => {});
  }
  process.exitCode = failures > 0 ? 1 : 0;
}

main().catch((e) => { console.error(String((e && e.stack) || e).split('\n').slice(0, 4).join('\n')); process.exit(1); });
