#!/usr/bin/env node
/**
 * discover-mailplus-reviews.js — find Daily Mail / Mail on Sunday theatre reviews in the
 * Mail+ e-edition and file them (BRO-9525).
 *
 * Since about Nov 2026 the Mail's theatre reviews are printed only in the paper and the
 * Mail+ e-edition (newspaper.dailymail.com/edition/showbiz/theatre/<id>/<slug>). The
 * section index is public; the article body and stars need the owner's Mail+ sign-in
 * (MAILPLUS_COOKIES via the paywall-cookie bundles, cookie-loader COOKIE_DOMAIN_MAP).
 *
 * Steps: read the index (plain fetch) -> keep items in the lookback window whose article
 * id is not already on a review file -> read each article with the subscriber cookies
 * (fetchPage, cookie-plain tier) -> split it into review sections (one review, or a
 * Friday "Theatre" column holding several) -> match each section to a UK show
 * (mailplus-edition.matchSectionToShow) -> hand the matched URLs to ingest-urls.js, one
 * run per show, which fetches, isolates a show's section, writes and scores the file.
 *
 * Without a Mail+ sign-in it reads the index only and says how many articles wait.
 * A run where every article came back logged out exits 1 (expired sign-in), so the
 * workflow's failure notice names it instead of finding nothing quietly.
 *
 * CLI: node scripts/discover-mailplus-reviews.js [--lookback-days=4] [--since=YYYY-MM-DD]
 *        [--max-articles=30] [--dry-run] [--ingest] [--plan-out=FILE]
 *        [--index-html=FILE] [--article-html-dir=DIR]   (offline fixtures, tests)
 *   --ingest       run ingest-urls.js for every matched show (CI). Without it: report only.
 *   --leads-out    write the reviews of shows we do not list, for uk-show-gaps-weekly.js.
 *   --plan-out     write { showId: [{url, outlet, critic}] } (dispatch-ingest-batch.js plan).
 */

'use strict';
// venue-write-guard-ok: section venues are matched against shows.json, never written to it (BRO-9525).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const mp = require('./lib/mailplus-edition');
const { titlesMatch } = require('./lib/title-normalization');
const { isArticleOutsideProductionWindow } = require('./lib/date-guard');
const { resolveSplitOutletByCritic } = require('./lib/review-normalization');
const { hasCookiesForUrl } = require('./lib/cookie-loader');
const { extractDailyMailBody } = require('./lib/article-extractor');
const { isolateMultiShowSection } = require('./lib/multi-show-section-extract');

const ROOT = path.join(__dirname, '..');
const CALLER = 'mailplus-edition';

function arg(name, fallback = null) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

/** Article id -> show ids it is already filed under (Daily Mail / Mail on Sunday review files). */
function filedArticleShows(reviewTextsDir) {
  const byId = new Map();
  if (!fs.existsSync(reviewTextsDir)) return byId;
  for (const show of fs.readdirSync(reviewTextsDir)) {
    const dir = path.join(reviewTextsDir, show);
    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!/^(daily-mail|mail-on-sunday)/.test(f) || !f.endsWith('.json')) continue;
      let raw;
      try { raw = fs.readFileSync(path.join(dir, f), 'utf8'); } catch { continue; }
      for (const m of raw.matchAll(/\/edition\/showbiz\/theatre\/(\d+)\//g)) {
        if (!byId.has(m[1])) byId.set(m[1], new Set());
        byId.get(m[1]).add(show);
      }
    }
  }
  return byId;
}

/**
 * "<show>|<outlet>" for every Mail review file that already holds a Mail+ edition url.
 * One file per outlet and critic: Marmion's It's a Wonderful Life printed both as a single
 * review and in a festive column, and filing both made the file's url swap on every run.
 */
function filedShowOutlets(reviewTextsDir) {
  const out = new Set();
  if (!fs.existsSync(reviewTextsDir)) return out;
  for (const show of fs.readdirSync(reviewTextsDir)) {
    let files;
    try { files = fs.readdirSync(path.join(reviewTextsDir, show)); } catch { continue; }
    for (const f of files) {
      const m = f.match(/^(daily-mail|mail-on-sunday)--.*\.json$/);
      if (!m) continue;
      let raw;
      try { raw = fs.readFileSync(path.join(reviewTextsDir, show, f), 'utf8'); } catch { continue; }
      if (/"url"\s*:\s*"https:\/\/(?:newspaper\.dailymail\.com|(?:www\.)?mailplus\.co\.uk)\/edition\//.test(raw)) out.add(`${show}|${m[1]}`);
    }
  }
  return out;
}

/** A Friday "Theatre" column (several reviews on one page), by its index headline. */
function isColumnItem(item) {
  return /^theatre$/i.test(String(item.headline || '').trim());
}

/**
 * The review sections of one article: every section heading in the body, else the
 * index standfirst's heading, else a single section named by the one UK show title that the
 * headline, standfirst or body prints (venue-checked when the standfirst
 * names one). Pure: shows and deps are passed in.
 */
function articleSections(article, item, shows, deps) {
  const sections = [];
  for (const p of article.paras || []) {
    const h = mp.sectionHeading(p);
    if (h) sections.push({ ...h, from: 'heading' });
  }
  if (sections.length) return sections;
  const sf = mp.parseReviewHeading(item.standfirst || '');
  if (sf) return [{ ...sf, from: 'standfirst' }];
  // A single review with a punning headline: find the show by title in the text.
  const venueLine = item.standfirst || '';
  const text = [item.headline, item.standfirst, ...(article.paras || [])].filter(Boolean).join(' \n ');
  const low = norm(text);
  const date = article.printDate || item.date;
  const hits = shows.filter(mp.isUkShow)
    .filter((s) => !date || !deps.outsideWindow(s, date))
    .filter((s) => { const t = norm(s.title); return t.length >= 4 && new RegExp(`(^|[^a-z0-9])${escapeRe(t)}([^a-z0-9]|$)`).test(low); })
    .filter((s) => !venueLine || !s.venue || mp.venuesMatch(venueLine, s.venue) || !hasVenueWords(venueLine));
  const uniq = [...new Map(hits.map((s) => [s.id, s])).values()];
  if (uniq.length === 1) return [{ title: uniq[0].title, venue: uniq[0].venue || null, stars: mp.starsFromText(text), from: 'text', showId: uniq[0].id }];
  return [];
}
function norm(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/['’‘]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}
function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function hasVenueWords(line) { return /\b(theatre|theater|playhouse|yard|warehouse|place|hall|opera|house|centre|center)\b/i.test(line); }

/** The outlet for an article: a Sunday edition, or a Mail on Sunday critic, files under mail-on-sunday. */
function outletForArticle(article, item) {
  const day = article.printDate || item.date;
  if (day && mp.isSundayEdition(day)) return 'mail-on-sunday';
  return resolveSplitOutletByCritic('daily-mail', article.author);
}

// Free reads only: the index is public (plain fetch); an article is read with the Mail+
// cookies and nothing else, so a dead sign-in never falls through to a paid scraper.
const MAX_INDEX_PAGES = 25;
const ARTICLE_GAP_MS = 3000;
const BACKFILL_DAYS = 60;

/**
 * Append index pages 2.. to `items` (page 1) while the oldest listed item is still on or
 * after `since`. Stops at a page that adds nothing new or at MAX_INDEX_PAGES.
 * @param {object[]} items parsed page 1, extended in place
 * @param {string} since YYYY-MM-DD
 * @param {(page:number)=>Promise<string>} pageHtml
 */
async function addOlderIndexPages(items, since, pageHtml) {
  for (let page = 2; page <= MAX_INDEX_PAGES && items.length && items[items.length - 1].date >= since; page++) {
    const seen = new Set(items.map((i) => i.id));
    const add = mp.parseEditionIndex(await pageHtml(page)).filter((i) => !seen.has(i.id));
    if (!add.length) break;
    items.push(...add);
  }
  return items;
}

/** Review sections about a show we have no page for, as rows for uk-show-gaps.js. */
function unlistedShows(unmatched) {
  return unmatched.filter((u) => u.section && u.url && u.date && !u.why)
    .map((u) => ({ o: u.outlet, d: String(u.date).slice(0, 10), h: `${u.section} review${u.venue ? `, ${u.venue}` : ''}`, u: u.url }));
}

async function fetchHtml(url, { directOnly }) {
  const { fetchPage } = require('./lib/scraper');
  const r = await fetchPage(url, directOnly ? { directOnly: true } : { tiers: ['cookies-plain'] });
  return r && r.content ? r.content : '';
}

async function main() {
  const lookbackDays = Number(arg('lookback-days', '4'));
  const since = arg('since') || new Date(Date.now() - lookbackDays * 86400000).toISOString().slice(0, 10);
  const maxArticles = Number(arg('max-articles', '30'));
  const dryRun = flag('dry-run');
  const ingest = flag('ingest') && !dryRun;
  const indexFixture = arg('index-html');
  const articleDir = arg('article-html-dir');

  const shows = JSON.parse(fs.readFileSync(require('./lib/shows-json-path').showsJsonPath(), 'utf8'));
  const showList = Array.isArray(shows) ? shows : (shows.shows || []);
  const deps = { titlesMatch, outsideWindow: (s, d) => isArticleOutsideProductionWindow(s, d) };
  const reviewTextsDir = process.env.REVIEW_TEXTS_DIR || path.join(ROOT, 'data', 'review-texts');
  const filed = filedArticleShows(reviewTextsDir);
  const filedOutlets = filedShowOutlets(reviewTextsDir);

  const indexHtml = indexFixture ? fs.readFileSync(indexFixture, 'utf8') : await fetchHtml(mp.THEATRE_INDEX_URL, { directOnly: true });
  const items = mp.parseEditionIndex(indexHtml);
  // A backfill reaches past page 1 (50 items, ~4 months): the archive pages back to 2023
  // with ?page=N. Read pages while the oldest item listed is still inside the window.
  if (!indexFixture) {
    await addOlderIndexPages(items, since, async (page) => {
      await new Promise((r) => setTimeout(r, 1500));
      return fetchHtml(`${mp.THEATRE_INDEX_URL}?page=${page}`, { directOnly: true }).catch(() => '');
    });
  }
  if (!items.length) {
    console.log('::error::Mail+ theatre index listed no articles (page changed or fetch blocked).');
    process.exitCode = 1;
    return;
  }
  // A single review is done once filed; a column is read again (within the lookback) until
  // every section it names is filed, so one failed section is retried.
  // Never-read articles first: a column already partly filed is read again only with budget
  // left, so a long backfill is not spent re-reading the same columns every run.
  const inWindow = items.filter((i) => i.date && i.date >= since && (!filed.has(i.id) || isColumnItem(i)));
  // A long backfill reads oldest first, so a caller can walk the archive forward by moving
  // the window start past what the last run read (unmatched articles are never filed, and
  // newest-first would read the same ones on every run).
  const neverRead = inWindow.filter((i) => !filed.has(i.id));
  if (lookbackDays > BACKFILL_DAYS) neverRead.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const fresh = [...neverRead, ...inWindow.filter((i) => filed.has(i.id))].slice(0, maxArticles);
  console.log(`Mail+ index: ${items.length} items, ${fresh.length} to read since ${since} (${filed.size} article ids already filed).`);

  const signedIn = !!hasCookiesForUrl(mp.THEATRE_INDEX_URL) || !!articleDir;
  if (!signedIn) {
    console.log(`::warning::No Mail+ sign-in (MAILPLUS_COOKIES) on this runner, so ${fresh.length} article(s) wait: ${fresh.map((i) => i.id).join(', ') || 'none'}.`);
    return;
  }

  const plan = {};
  const report = { read: 0, walled: 0, failed: 0, unreadable: 0, matched: 0, unmatched: [], ambiguous: [] };
  for (const [n, item] of fresh.entries()) {
    // Space out a long read so the subscriber account is not read like a bot.
    if (n > 0 && fresh.length > 10 && !articleDir) await new Promise((r) => setTimeout(r, ARTICLE_GAP_MS));
    let html = '';
    try {
      html = articleDir ? fs.readFileSync(path.join(articleDir, `${item.id}.html`), 'utf8') : await fetchHtml(item.url, { directOnly: false });
    } catch (e) {
      report.failed++;
      console.log(`  ${item.id}: fetch failed (${e.message})`);
      continue;
    }
    const article = mp.parseEditionArticle(html);
    report.read++;
    if (article.authorised === false) {
      report.walled++;
      console.log(`  ${item.id}: logged-out page (${item.headline})`);
      continue;
    }
    if (article.authorised !== true) {
      // No sign-in flag at all: a changed page or an error page, not an expired sign-in.
      report.unreadable++;
      console.log(`  ${item.id}: page without the Mail+ reader markup (${item.headline})`);
      continue;
    }
    const outlet = outletForArticle(article, item);
    const sections = articleSections(article, item, showList, deps);
    // The text ingest-urls will store, cut the way it will cut it: a section the gate would
    // refuse (or a column it would keep whole for one show) is reported, never planned.
    const bodyText = extractDailyMailBody(html);
    const column = isColumnItem(item) || sections.filter((x) => x.from === 'heading').length >= 2;
    if (!sections.length) report.unmatched.push({ id: item.id, headline: item.headline, why: 'no review heading or show title found' });
    for (const sec of sections) {
      const hit = sec.showId ? { show: showList.find((s) => s.id === sec.showId), how: 'text' }
        : mp.matchSectionToShow({ title: sec.title, venue: sec.venue, date: article.printDate || item.date }, showList, deps);
      if (!hit) { report.unmatched.push({ id: item.id, headline: item.headline, section: sec.title, venue: sec.venue, url: item.url, outlet, date: article.printDate || item.date }); continue; }
      if (hit.ambiguous) { report.ambiguous.push({ id: item.id, section: sec.title, shows: hit.ambiguous.map((s) => s.id) }); continue; }
      const cut = isolateMultiShowSection(item.url, bodyText, hit.show.title);
      if (column && cut.action !== 'isolated') {
        report.unmatched.push({ id: item.id, headline: item.headline, section: sec.title, venue: sec.venue, why: `column section not separable (${cut.action})` });
        continue;
      }
      if ((filed.get(item.id) || new Set()).has(hit.show.id)) continue; // already on file
      // This outlet's Mail+ review of the show is already filed (from another printing).
      if (filedOutlets.has(`${hit.show.id}|${outlet}`)) continue;
      const list = (plan[hit.show.id] = plan[hit.show.id] || []);
      if (list.some((e) => e.url === item.url || e.outlet === outlet)) continue;
      report.matched++;
      list.push({ url: item.url, outlet, critic: article.author || null });
      console.log(`  ${item.id}: ${sec.title}${sec.venue ? ` (${sec.venue})` : ''} -> ${hit.show.id} [${hit.how}, ${outlet}${sec.stars != null ? `, ${sec.stars}*` : ''}]`);
    }
  }
  for (const u of report.unmatched) console.log(`  unmatched ${u.id}: ${u.section || u.headline}${u.venue ? ` (${u.venue})` : ''}${u.why ? ` - ${u.why}` : ''}`);
  for (const a of report.ambiguous) console.log(`  ambiguous ${a.id}: ${a.section} -> ${a.shows.join(', ')}`);
  console.log(`Read ${report.read}, logged out ${report.walled}, unreadable ${report.unreadable}, fetch failed ${report.failed}, matched ${report.matched} section(s) to ${Object.keys(plan).length} show(s).`);

  const planOut = arg('plan-out');
  if (planOut) fs.writeFileSync(planOut, JSON.stringify(plan, null, 2) + '\n');

  if (report.read > 0 && report.walled === report.read) {
    console.log('::error::Every Mail+ article came back logged out: the Mail+ sign-in has expired. Renew it on the Mac (renew-cookies.js --outlet=mailplus --manual).');
    process.exitCode = 1;
  } else if (fresh.length > 0 && report.read === report.unreadable) {
    // Nothing came back as a Mail+ article page at all: every fetch failed or the markup changed.
    console.log(`::error::No Mail+ article could be read (${report.failed} fetch failure(s), ${report.unreadable} page(s) without the reader markup).`);
    process.exitCode = 1;
  }

  // A reviewed show we do not list: the weekly UK finder counts it next to the other papers (BRO-10515).
  const leadsOut = arg('leads-out');
  // No file on a failed read: the finder reports that rather than counting no Daily Mail reviews.
  if (leadsOut && !process.exitCode) fs.writeFileSync(leadsOut, JSON.stringify(unlistedShows(report.unmatched), null, 2) + '\n');

  if (!ingest) return;
  let failed = 0;
  for (const [showId, entries] of Object.entries(plan)) {
    const file = path.join(os.tmpdir(), `mailplus-${showId}.txt`);
    fs.writeFileSync(file, entries.map((e) => `${e.url} ${e.outlet}${e.critic ? ` | ${e.critic}` : ''}`).join('\n') + '\n');
    const r = spawnSync(process.execPath, [path.join(__dirname, 'ingest-urls.js'), `--show=${showId}`, `--urls=${file}`, `--caller=${CALLER}`],
      { stdio: 'inherit', env: { ...process.env, INGEST_CALLER: CALLER } });
    if (r.status !== 0) { failed++; console.log(`::warning::ingest-urls failed for ${showId} (exit ${r.status}).`); }
  }
  if (failed) process.exitCode = 1;
}

module.exports = { unlistedShows, articleSections, outletForArticle, filedArticleShows, filedShowOutlets, isColumnItem, addOlderIndexPages };

if (require.main === module) {
  // --help prints the header comment and exits before any fetch.
  require('./lib/cli-help').exitOnHelp(module);
  // fetchPage may start a browser tier; close it so the process exits (BRO-4623).
  const { runMain } = require('./lib/run-main');
  runMain(main, { teardown: [() => require('./lib/scraper').cleanup()] });
}
