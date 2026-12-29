#!/usr/bin/env node
'use strict';

/**
 * BRO-7250: list a finder city's local professional productions (running now or opening in ~3 months) from the
 * producing theatres' seasons, before any review exists.
 *
 *   node scripts/city-season-sync.js --city=san-diego [--id=bro-7250-sd] [--apply] [--max=N] [--cache=<dir>] [--out=<actions.json>]
 *
 * Reads BroadwayWorld's regional listing plus each SEASON_SOURCES page (LLM-read, every row checked against the page
 * text, see scripts/lib/city-season.js), drops shows the hub already has, fetches real art into public/images/shows/<id>/
 * (a show with no usable image is skipped, never added imageless), and writes add-show actions for new-fix-plan.js
 * --actions. Without --apply nothing is written to disk except the report.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fetchPage, cleanup } = require('./lib/scraper');
const F = require('./lib/city-review-finder');
const S = require('./lib/city-season');
const { getFinder, SEASON_SOURCES, MULTI_HOUSE_COMPANIES, seasonFetchOptions } = require('./lib/city-finder-config');
const { pageToText, readSeasonPage } = require('./lib/season-page-reader');
const { isShoutedTitle, isExemptFromTitleCase } = require('./lib/title-display-case');

const ROOT = path.join(__dirname, '..');
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const flag = (k) => process.argv.includes(`--${k}`);
const today = arg('today', new Date().toISOString().slice(0, 10));

function makeFetch(cacheDir) {
  if (cacheDir) fs.mkdirSync(cacheDir, { recursive: true });
  const mem = new Map(); // one fetch per URL per run: the date check and the art lookup read the same production page
  return (url) => { if (!mem.has(url)) mem.set(url, fetchOnce(url)); return mem.get(url); };
  async function fetchOnce(url) {
    const f = cacheDir && path.join(cacheDir, crypto.createHash('sha1').update(url).digest('hex') + '.json');
    if (f && fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
    let r = null;
    try { const p = await fetchPage(url, { skipVerify: true, ...seasonFetchOptions(url) }); r = p && p.content ? { content: p.content, finalUrl: p.finalUrl || p.url || url } : null; } catch { r = null; }
    if (f && r) fs.writeFileSync(f, JSON.stringify(r));
    return r;
  }
}

async function bwwRows(city, getPage) {
  const rows = [];
  for (let page = 1; page <= 15; page++) {
    const r = await getPage(`https://www.broadwayworld.com/${city.bwwRegion}/regionalshows/${page > 1 ? `?page=${page}` : ''}`);
    const got = F.parseBwwRegionalShows((r && r.content) || '', city.bwwRegion);
    if (!got.length) break;
    rows.push(...got);
  }
  return rows;
}

async function pageRows(city, getPage, log, pageStats = []) {
  const out = [];
  for (const t of city.theatres) {
    const src = SEASON_SOURCES[t.name];
    for (const url of (src && src.pages) || []) {
      try {
        const r = await getPage(url);
        if (!r) { log.push(`page unreachable: ${t.name} ${url}`); pageStats.push({ theatre: t.name, url, read: 0, kept: 0, error: 'unreachable' }); continue; }
        const { text, links } = pageToText(r.content, r.finalUrl);
        if (text.length < 300) { log.push(`page too short: ${t.name} ${url}`); pageStats.push({ theatre: t.name, url, read: 0, kept: 0, error: 'too-short' }); continue; }
        const llm = await readSeasonPage({ theatre: t.name, city: t.city || city.defaultCity, today, horizon: F.addDays(today, S.HORIZON_DAYS), text });
        const kept = S.fromPageRows(llm, { theatre: t, pageText: text, pageLinks: links, pageUrl: r.finalUrl, today });
        log.push(`${t.name}: ${llm.length} read, ${kept.length} kept`);
        // BRO-8455: a 404 or nav-only season URL (Lamb's, Greater Boston Stage) read 0 rows for weeks unnoticed;
        // per-page counts land in the report so scripts/audit-us-local-hubs.js can name dead season sources.
        pageStats.push({ theatre: t.name, url, read: llm.length, kept: kept.length });
        out.push(...kept);
      } catch (e) { log.push(`page failed: ${t.name} ${url}: ${String(e.message).slice(0, 120)}`); pageStats.push({ theatre: t.name, url, read: 0, kept: 0, error: 'failed' }); }
    }
  }
  return out;
}

async function download(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BroadwayScorecard/1.0)' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

const seasonPages = new Set(Object.values(SEASON_SOURCES).flatMap((x) => x.pages || []));
/** The row's production-specific page (never a site root, a season page or the BroadwayWorld listing), or null. */
const productionPage = (row) => [row.pageUrl].find((x) => x && !/^https?:\/\/[^/]+\/?$/.test(x) && !seasonPages.has(x) && !/broadwayworld\.com/i.test(x)) || null;

/**
 * BRO-7291 class 6: the run the production's own page prints wins over the season page / listing; a row whose
 * sources disagree and whose page prints no run is held (reported, not added).
 */
async function settleDates(row, getPage) {
  const u = productionPage(row);
  const r = u ? await getPage(u) : null;
  const text = r ? pageToText(r.content, r.finalUrl).text : '';
  const range = r ? S.runRangeFromShowPage(text, { year: Number(row.start.slice(0, 4)), title: row.title }) : null;
  const out = S.settleRunDates(row, range, u);
  // BRO-10282: a page that credits a score is a musical's, whatever the listing or title list said.
  if (r && S.typeFromShowPage(text, row.title)) out.row = { ...out.row, type: 'musical' };
  // BRO-8402: a multi-house company (ArtsEmerson) is not a building; the venue is the house the production page prints.
  const houses = MULTI_HOUSE_COMPANIES[row.theatre];
  const venue = houses && r ? S.venueFromShowPage({ text, html: r.content }, houses) : null;
  return venue ? { ...out, row: { ...out.row, venue } } : out;
}

/**
 * BRO-9317: the cased title for a shouted row, from the theatre's own pages only (BroadwayWorld's metadata is
 * capitals too): the production page's metadata or text first, then the theatre's season pages' text.
 * Never from a URL or the shouted string itself. Returns { title, from } or null (the row is held).
 */
async function casedTitle(row, city, getPage) {
  const prod = productionPage(row);
  if (prod) {
    const r = await getPage(prod);
    const t = r && (S.casedFromMeta(row.title, r.content) || S.casedSpelling(row.title, pageToText(r.content, r.finalUrl).text));
    if (t) return { title: t, from: prod };
  }
  const src = SEASON_SOURCES[row.theatre];
  for (const u of (src && src.pages) || []) {
    const r = await getPage(u);
    const t = r && S.casedSpelling(row.title, pageToText(r.content, r.finalUrl).text);
    if (t) return { title: t, from: u };
  }
  return null;
}

/** First usable art for a row: the listing image, else the production page's og:image. Returns a Buffer or null. */
async function findArt(row, getPage) {
  const cands = [row.image];
  // A season page's og:image is the theatre's site-wide banner; only a production-specific page can supply art.
  for (const u of [row.pageUrl].filter((x) => x && !/^https?:\/\/[^/]+\/?$/.test(x) && !seasonPages.has(x))) {
    const r = await getPage(u);
    const m = r && (/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(r.content) || /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i.exec(r.content));
    if (m) { try { cands.push(new URL(m[1].replace(/&amp;/g, '&'), r.finalUrl).href); } catch { /* skip */ } }
  }
  const sharp = require('sharp');
  for (const u of cands.filter(Boolean)) {
    try {
      const buf = await download(u);
      const meta = await sharp(buf).metadata();
      if ((meta.width || 0) >= 300 && (meta.height || 0) >= 200 && !/logo|placeholder|default/i.test(u)) return buf;
    } catch { /* next */ }
  }
  return null;
}

/**
 * Render and write a new show's poster + thumbnail. BRO-8701: refuses (returns null, writes nothing) when the
 * rendered bytes are already served by an unrelated show. planArt only catches a banner shared within one run;
 * a theatre's site-wide banner fetched on two different days (San Diego Musical Theatre's SDMT banner on
 * A Christmas Story 11-28 and Jesus Christ Superstar 11-29) slipped past it and turned the live-data
 * duplicate-art test red. Same byte-level guard fetch-show-images-auto.js applies (BRO-7390).
 * @param {object} [opts] { shows: every show (incl. pending plan rows) to compare against; default data/shows.json,
 *   show: the row being added (its title lets a same-title production legitimately share art), publicDir,
 *   log: called with the refusal reason }
 * @returns {Promise<{poster:string,thumbnail:string}|null>}
 */
async function writeArt(id, buf, opts = {}) {
  const sharp = require('sharp');
  const { findContentOwner } = require('./lib/duplicate-images');
  const publicDir = opts.publicDir || path.join(ROOT, 'public');
  const base = opts.shows || JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8')).shows;
  // findContentOwner skips the candidate's own row but needs it to judge relatedness (same title, priorRuns).
  const shows = opts.show && !base.some((s) => s && s.id === id) ? [...base, { ...opts.show, id, images: undefined }] : base;
  const dir = path.join(publicDir, 'images', 'shows', id);
  const poster = await sharp(buf).resize(480, 720, { fit: 'cover', position: 'attention' }).webp({ quality: 82 }).toBuffer();
  const thumbnail = await sharp(buf).resize(300, 450, { fit: 'cover', position: 'attention' }).webp({ quality: 80 }).toBuffer();
  for (const [format, bytes] of [['poster', poster], ['thumbnail', thumbnail]]) {
    const owner = findContentOwner(id, bytes, shows, publicDir);
    if (owner) {
      const why = `${id}: ${format} is byte-identical to ${owner}'s art (a shared site-wide banner), added without art`;
      if (opts.log) opts.log(why); else console.log(`   ✗ ${why}`);
      // A leftover from an earlier refused or failed run under this new id would be staged by plan-art-paths
      // and re-attached by the disk fallback (heal-shows), defeating the refusal.
      for (const f of ['poster.webp', 'thumbnail.webp', 'sm/poster.webp.webp', 'sm/thumbnail.webp.webp']) fs.rmSync(path.join(dir, f), { force: true });
      return null;
    }
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'poster.webp'), poster);
  fs.writeFileSync(path.join(dir, 'thumbnail.webp'), thumbnail);
  return { poster: `/images/shows/${id}/poster.webp`, thumbnail: `/images/shows/${id}/thumbnail.webp` };
}

async function main() {
  const city = getFinder(arg('city', 'san-diego'));
  const planId = arg('id', 'bro-7250');
  const getPage = makeFetch(arg('cache', null));
  const log = [];
  const shows = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8')).shows;
  const hubs = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'city-hubs.json'), 'utf8'));
  const hubEntry = Object.entries(hubs.hubs).find(([, h]) => h.finder && h.finder.key === city.key);
  if (!hubEntry) throw new Error(`no data/city-hubs.json entry with finder.key=${city.key}`);
  const [hubSlug, hub] = hubEntry;
  const hubShows = shows.filter((s) => s.city === hubSlug);

  const taken = new Set(shows.map((s) => s.id));
  const pending = [];
  let retired = () => false;
  try { retired = require('./lib/retired-show-ids').isRetiredId; } catch { /* registry missing */ }
  const pf = path.join(ROOT, 'data', 'pending-fixes');
  if (fs.existsSync(pf)) {
    const plans = [];
    for (const f of fs.readdirSync(pf)) { if (f.startsWith(planId)) continue; try { plans.push(JSON.parse(fs.readFileSync(path.join(pf, f), 'utf8'))); } catch { /* skip */ } }
    for (const sh of S.pendingShows(plans)) { taken.add(sh.id); pending.push(sh); }
  }

  const bwwAll = await bwwRows(city, getPage);
  if (!bwwAll.length) log.push('WARN: BroadwayWorld listing returned no rows');
  const bww = S.fromBwwRows(bwwAll, city, today);
  const pageStats = [];
  const pages = await pageRows(city, getPage, log, pageStats);
  const rows = S.mergeSeason([bww, pages]);

  const actions = [];
  const report = { city: city.key, today, read: { bww: bww.length, pages: pages.length }, pageStats, added: [], corrected: [], existing: [], skipped: [] };
  const corrections = [];
  const cands = [];
  for (const merged of rows) {
    const settled = await settleDates(merged, getPage);
    let row = settled.row;
    if (settled.held) { report.skipped.push(`${row.title}: held, ${settled.held}`); continue; }
    if (row !== merged && (row.start !== merged.start || row.end !== merged.end)) log.push(`${row.title}: production page run ${row.start}..${row.end} replaces ${merged.start}..${merged.end}`);
    if (!S.usableWindow({ ...row, start: row.firstPerformance || row.start }, today)) { report.skipped.push(`${row.title}: production page run ${row.start}..${row.end} is outside the window`); continue; }
    const have = S.findExisting(row, [...hubShows, ...pending]);
    if (have) {
      const edits = pending.includes(have) ? [] : S.correctListed(have, row);
      if (edits.length) { corrections.push(...edits); report.corrected.push(`${have.id}: ${edits.map((e) => `${e.field} ${have[e.field] ?? null} -> ${e.newValue}`).join('; ')}`); }
      report.existing.push(`${row.title} (${have.id})`);
      continue;
    }
    const id = S.showId(row, taken);
    if (!id || retired(id)) { report.skipped.push(`${row.title}: id taken or retired`); continue; }
    if (cands.length >= (Number(arg('max', 0)) || Infinity) + 2) { report.skipped.push(`${row.title}: over the per-run cap`); continue; } // before the art download; +2 spare for banner rejects
    // BRO-9317: BroadwayWorld's listing prints titles in capitals; a shouted title fails validate-data and blocks every
    // core-data push. Use the casing the theatre's own pages give, or hold the row. After the
    // existing/id/cap checks so a row we would skip anyway costs no extra fetch.
    if (isShoutedTitle(row.title) && !isExemptFromTitleCase(null, row.title)) {
      const cased = await casedTitle(row, city, getPage);
      if (!cased) { report.skipped.push(`${row.title}: held, shouted title and no theatre page gives its casing`); continue; }
      log.push(`${row.title}: casing from ${cased.from}: ${cased.title}`);
      row = { ...row, title: cased.title };
    }
    const art = await findArt(row, getPage);
    // BRO-8455 item 3: no real image no longer drops the production (the Grinch, Scrooge, Fargo, A Christmas
    // Story were all lost this way). The row is added without art; validate-data flags it and the Mon/Thu
    // fetch-show-images cron fills it. Holiday shows are the ones whose theatre banner is the only image.
    taken.add(id);
    cands.push({ row, id, art, hash: art ? crypto.createHash('sha1').update(art).digest('hex') : null });
  }
  // One banner shared by several productions is the theatre's site-wide image, not that show's art (planArt: never drops the show).
  const artPlan = S.planArt(cands);
  const max = Number(arg('max', 0)) || Infinity; // per-run cap (daily job): the rest wait for the next run
  for (const [i, c] of cands.entries()) {
    if (actions.length >= max) { report.skipped.push(`${c.row.title}: over the per-run cap`); continue; }
    const show = S.buildShow(c.row, { id: c.id, hubSlug, hub, city, today });
    if (!artPlan[i].withArt) {
      report.noArt = [...(report.noArt || []), `${c.row.title}: ${artPlan[i].note}, added without art`];
    } else if (flag('apply')) {
      const images = await writeArt(c.id, c.art, { shows: [...shows, ...pending], show, log: (why) => log.push(why) });
      if (images) { show.images = images; pending.push(show); } // later candidates in this run compare against it
      else report.noArt = [...(report.noArt || []), `${c.row.title}: image already served by another show (site-wide banner), added without art`];
    } else {
      show.images = { poster: `/images/shows/${c.id}/poster.webp`, thumbnail: `/images/shows/${c.id}/thumbnail.webp` };
    }
    actions.push({ type: 'add-show', show, description: `add ${c.id}` });
    report.added.push({ id: c.id, title: c.row.title, theatre: c.row.theatre, venue: show.venue, start: c.row.start, end: c.row.end, sources: c.row.sources }); // venue-write-guard-ok: report row only, show.venue was already sanitized by buildShow
  }
  actions.push(...corrections);
  const out = arg('out', path.join(process.env.TMPDIR || '/tmp', `${planId}-actions.json`));
  if (flag('apply')) fs.writeFileSync(out, JSON.stringify(actions, null, 1) + '\n');
  fs.mkdirSync(path.join(ROOT, 'data', 'audit'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', 'audit', `city-season-${city.key}.json`), JSON.stringify({ ...report, log }, null, 1) + '\n');
  console.log(log.join('\n'));
  console.log(`${city.key}: ${report.added.length} new (${flag('apply') ? `actions -> ${out}` : 'dry run'}), ${report.existing.length} already on the hub, ${report.skipped.length} skipped`);
  for (const a of report.added) console.log(`  + ${a.title} @ ${a.theatre} ${a.start}..${a.end} [${a.sources.join('+')}]`);
  for (const c of report.corrected) console.log(`  ~ ${c}`);
  for (const s of report.skipped) console.log(`  - ${s}`);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => cleanup && cleanup());
module.exports = { main, download, writeArt, settleDates, casedTitle };
