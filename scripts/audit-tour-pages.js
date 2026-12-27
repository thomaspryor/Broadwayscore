#!/usr/bin/env node
'use strict';
// Audit every national-tour surface on the live site (BRO-4723).
//
// Crawls the tours list, every category:'tour' show page and every
// /tours/<city> page the data says should exist, and checks each against
// data/shows.json, data/tour-schedules.json and data/tour-tickets.json:
// stale "Now in", stops past closing, copied/merged schedules, wrong
// Broadway parent or borrowed art, missing poster/runtime/synopsis, ticket
// links on the wrong stop or on closed tours, review counts that disagree,
// noindex vs sitemap, Event JSON-LD validity, city page venues/dates, and
// (with --mobile) horizontal overflow at 390px.
//
// Usage:
//   node scripts/audit-tour-pages.js                 # prod, all checks but mobile
//   node scripts/audit-tour-pages.js --mobile        # add the 390px overflow probe (Playwright)
//   node scripts/audit-tour-pages.js --base=http://localhost:3000
//   node scripts/audit-tour-pages.js --json=out.json --summary
//   node scripts/audit-tour-pages.js --data-only     # data checks, no network
//   node scripts/audit-tour-pages.js --alert         # one Linear card per error code (CI)
// Exit: 0 clean (warnings allowed; with --alert, also when every error has a
// card), 1 errors found, 2 could not run, 3 --alert could not file a card.
// Pure checks: scripts/lib/tour-page-audit.js (tests/unit/tour-page-audit.test.mjs).

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');

if (require.main === module && hasHelpFlag(process.argv.slice(2))) {
  console.log('audit-tour-pages.js [--base=URL] [--mobile] [--warnings] [--json=FILE] [--summary] [--data-only] [--alert] [--today=YYYY-MM-DD]');
  process.exit(0);
}

const A = require('./lib/tour-page-audit');
const { searchCameUpEmpty } = require('./lib/tour-art');

// Error codes from the last --alert run (deploy-lag confirmation, see runAlerts).
const LAST_CODES_FILE = path.join(__dirname, '..', 'data', 'audit', 'tour-audit-last-codes.json');

const args = Object.fromEntries((require.main === module ? process.argv.slice(2) : []).map(a => {
  const m = a.match(/^--([^=]+)(?:=(.*))?$/);
  return m ? [m[1], m[2] ?? true] : [a, true];
}));
const BASE = String(args.base || 'https://broadwayscorecard.com').replace(/\/$/, '');
const ROOT = path.join(__dirname, '..');
const today = args.today || new Date().toISOString().slice(0, 10);
const readJson = p => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));

async function fetchText(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60000), redirect: 'manual', headers: { 'user-agent': 'BroadwayScorecard-tour-audit/1.0' } });
      // A 5xx or 429 is usually a blip: retry before it becomes a finding.
      if ((res.status >= 500 || res.status === 429) && i < tries - 1) {
        await new Promise(r => setTimeout(r, 2000 * (i + 1)));
        continue;
      }
      const text = res.status === 200 ? await res.text() : '';
      return { status: res.status, text, location: res.headers.get('location') };
    } catch (e) {
      if (i === tries - 1) return { status: 0, text: '', error: e.message };
      await new Promise(r => setTimeout(r, 1000 * (i + 1)));
    }
  }
  return { status: 0, text: '' };
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

/** The audit could not run at all (exit 2), as opposed to finding errors. */
class AuditUnrunnable extends Error {}

async function sitemapUrls(fetchText, BASE) {
  const robots = await fetchText(`${BASE}/robots.txt`);
  let maps = (robots.text.match(/^Sitemap:\s*(\S+)/gim) || []).map(l => l.replace(/^Sitemap:\s*/i, ''));
  if (!maps.length) maps = [`${BASE}/sitemap.xml`];
  const urls = new Set();
  for (const m of maps) {
    const r = await fetchText(m.replace(/^https?:\/\/[^/]+/, BASE));
    for (const loc of r.text.match(/<loc>[^<]+<\/loc>/g) || []) urls.add(loc.replace(/<\/?loc>/g, '').replace(/^https?:\/\/[^/]+/, ''));
  }
  return urls;
}

async function mobileOverflow(paths) {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { return { skipped: 'playwright not installed' }; }
  // Was a hand-rolled copy of the cloud-chromium probe. scripts/lib/playwright-exe.js
  // (BRO-6258) is the one place that logic lives; it returns {} on the Mac and in
  // GitHub Actions, so this is a no-op everywhere but cloud.
  const { launchExtras } = require('./lib/playwright-exe');
  const browser = await chromium.launch({ headless: true, ...launchExtras(chromium) });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const results = [];
  await pool(paths, 3, async p => {
    const page = await ctx.newPage();
    try {
      await page.goto(`${BASE}${p}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(800);
      const r = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        const sw = document.documentElement.scrollWidth;
        const offenders = [];
        if (sw > vw + 1) {
          for (const el of document.querySelectorAll('body *')) {
            const b = el.getBoundingClientRect();
            if (b.width && b.right > vw + 1) {
              let hidden = false;
              for (let a = el.parentElement; a; a = a.parentElement) {
                const o = getComputedStyle(a).overflowX;
                if (o === 'hidden' || o === 'auto' || o === 'scroll' || o === 'clip') { hidden = true; break; }
              }
              if (!hidden) offenders.push(`${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}.${String(el.className).split(' ').slice(0, 3).join('.')} right=${Math.round(b.right)}`);
            }
            if (offenders.length >= 3) break;
          }
        }
        return { vw, sw, offenders };
      });
      if (r.sw > r.vw + 1) results.push({ path: p, ...r });
    } catch (e) {
      results.push({ path: p, error: e.message });
    } finally { await page.close(); }
  });
  await browser.close();
  return { results };
}

/**
 * Every check but the mobile probe, over injected data and page fetches, so
 * tests/unit/tour-audit-real-pages.test.ts can run the whole audit against the
 * pages the current source renders (BRO-7118). `data` is { shows, hubs,
 * schedules, tickets, artAttempts }; `fetchText(url)` answers { status, text };
 * `imageStatus(url)` answers an HTTP status. Throws AuditUnrunnable when the
 * site cannot be read.
 */
async function auditTourPages({ data, fetchText, imageStatus, base: BASE, today, dataOnly = false, cityLinks = true }) {
  // A page built before midnight UTC is still the live one until the next
  // deploy, so yesterday's answer is accepted too.
  const todays = [A.addDays(today, -1), today];
  const { shows, artAttempts = {} } = data;
  const byId = new Map(shows.map(s => [s.id, s]));
  const tours = shows.filter(s => s.category === 'tour');
  // City hubs list each metro's own productions beside its tour stops (BRO-6728).
  const localShows = shows.filter(s => s.category === 'regional');
  const hubs = Object.fromEntries(Object.entries(data.hubs || {}).filter(([, h]) => h.launched === true));
  const { schedules, tickets } = data;
  if (!tours.length) throw new AuditUnrunnable('No category:tour shows in data/shows.json (stub data?)');

  const findings = [];
  const add = fs_ => findings.push(...fs_);

  // With no stops there is nothing to search, which is a final answer only for
  // a closed tour (no stops will come) or one with no parent to take art from.
  // A running tour with a parent has not been searched yet (BRO-7118).
  const artSearchedNone = t => searchCameUpEmpty(artAttempts[t.id])
    || (!((schedules[t.id] || {}).stops || []).length && (t.status === 'closed' || !byId.has(t.tourOf)));

  // 1. Data checks (no network).
  for (const t of tours) {
    add(A.checkTourData({ show: t, parent: byId.get(t.tourOf), schedule: schedules[t.id], tickets: tickets[t.id] || [], others: schedules, today, shows, artSearchedNone: artSearchedNone(t) }));
  }
  for (const id of Object.keys(schedules)) {
    const s = byId.get(id);
    if (!s) findings.push({ severity: 'error', code: 'schedule-orphan', where: `data:${id}`, message: 'schedule for an id not in shows.json' });
    else if (s.category !== 'tour') findings.push({ severity: 'error', code: 'schedule-non-tour', where: `data:${id}`, message: `schedule attached to a ${s.category} show` });
  }
  for (const id of Object.keys(tickets)) if (!schedules[id]) findings.push({ severity: 'error', code: 'tickets-orphan', where: `data:${id}`, message: 'ticket rows for a tour with no schedule' });

  let pagesChecked = 0;
  let cityCount = 0;
  let mobilePaths = [];
  if (!dataOnly) {
    // 2. Tours list + sitemap.
    const sitemap = await sitemapUrls(fetchText, BASE);
    if (!sitemap.size) throw new AuditUnrunnable(`Could not read the sitemap from ${BASE}`);
    const listUrl = '/browse/broadway-national-tours';
    const listRes = await fetchText(`${BASE}${listUrl}`);
    if (listRes.status !== 200) throw new AuditUnrunnable(`${listUrl} returned ${listRes.status}`);
    const list = A.parseListPage(listRes.text);
    pagesChecked++;
    const listed = new Map(list.shows.filter(s => byId.get(s.id)?.category === 'tour').map(s => [s.id, s]));
    // Listed tours are indexed and on the list: a missing schedule is an error there.
    for (const f of findings) if (f.code === 'schedule-missing' && listed.has(f.where.slice(5))) f.severity = 'error';
    for (const s of list.shows) if (!byId.has(s.id) || byId.get(s.id).category !== 'tour') findings.push({ severity: 'error', code: 'list-non-tour', where: listUrl, message: `list links /show/${s.id}, not a tour` });
    if (list.countLabel != null && list.countLabel !== listed.size) findings.push({ severity: 'error', code: 'list-count-label', where: listUrl, message: `"${list.countLabel} shows" label, ${listed.size} cards` });
    if (/noindex/.test(list.robots)) findings.push({ severity: 'error', code: 'list-noindex', where: listUrl, message: 'tours list is noindex' });
    if (!sitemap.has(listUrl)) findings.push({ severity: 'error', code: 'list-not-in-sitemap', where: listUrl, message: 'tours list missing from sitemap' });
    for (const [id, s] of listed) {
      const t = byId.get(id);
      const nn = A.nowNext((schedules[id] && schedules[id].stops) || [], today);
      if (t.status === 'closed' && s.line) findings.push({ severity: 'error', code: 'list-closed-now-next', where: listUrl, message: `${id} is closed but its card says "${s.line}"` });
      if (s.line && /^Now in/.test(s.line) && !nn.now && !A.nowNext(schedules[id]?.stops || [], todays[0]).now) findings.push({ severity: 'error', code: 'list-now-stale', where: listUrl, message: `${id} card says "${s.line}", nothing playing today` });
    }

    // 3. City pages the data says exist.
    // City pages count SCORED tours only (isTourListed in data-tour-cities.ts),
    // not everything on the tours list: the list also carries unscored running
    // tours under "Reviews coming in" (BRO-4931). A scored tour's public JSON
    // carries `cs`; an unscored one's does not.
    const scoredIds = new Set();
    const jsonCache = new Map();
    await pool([...listed.keys()], 6, async id => {
      const r = await fetchText(`${BASE}/data/shows/${id}.json`);
      jsonCache.set(id, r);
      let d = null;
      try { d = JSON.parse(r.text); } catch { /* handled below */ }
      // A listed tour with no readable public JSON is a real anomaly, and
      // treating it as unscored would drop its cities and raise false errors.
      if (r.status !== 200 || !d) { findings.push({ severity: 'error', code: 'list-tour-json-unreadable', where: `/data/shows/${id}.json`, message: `HTTP ${r.status}, cannot tell if ${id} is scored` }); return; }
      if (A.isScoredSlim(d)) scoredIds.add(id);
    });
    const expected = A.expectedCities({ tours, schedules, listedIds: scoredIds, today });
    const expectedYesterday = A.expectedCities({ tours, schedules, listedIds: scoredIds, today: todays[0] });
    const cityPages = new Set(expected.keys());
    const cityPagesPrev = new Set(expectedYesterday.keys());
    // Hub pages exist and index whatever their tour count; the tours list
    // still follows the tour-only cities above.
    const pagesToCheck = A.withHubs(expected, hubs);
    // The show page's schedule card links hub pages too (src/app/show/[slug]/page.tsx
    // passes getTourCities() plus HUB_CITIES), so its city links are checked
    // against that same set (BRO-8576).
    const showCityPages = new Set([...cityPages, ...Object.keys(hubs)]);
    const showCityPagesPrev = new Set([...cityPagesPrev, ...Object.keys(hubs)]);
    cityCount = pagesToCheck.size;
    for (const p of sitemap) {
      const m = p.match(/^\/tours\/([^/]+)$/);
      if (m && !pagesToCheck.has(m[1]) && !expectedYesterday.has(m[1])) findings.push({ severity: 'error', code: 'sitemap-city-unexpected', where: p, message: 'city page in sitemap but data gives it no page' });
    }
    if (list.cityLinks.length) {
      // Same one-day build lag as the sitemap check: a link is dead only when
      // neither day's data builds the page, and missing only when both do.
      for (const c of list.cityLinks) if (!cityPages.has(c) && !cityPagesPrev.has(c)) findings.push({ severity: 'error', code: 'list-city-dead-link', where: listUrl, message: `links /tours/${c}, which the data gives no page` });
      for (const c of cityPages) if (cityPagesPrev.has(c) && !list.cityLinks.includes(c)) findings.push({ severity: 'error', code: 'list-city-missing', where: listUrl, message: `city page /tours/${c} is not linked from the tours list` });
    }

    // 4. Every tour show page.
    await pool(tours, 6, async t => {
      const url = `/show/${t.slug || t.id}`;
      const [r, j] = await Promise.all([fetchText(`${BASE}${url}`), jsonCache.get(t.id) || fetchText(`${BASE}/data/shows/${t.id}.json`)]);
      pagesChecked++;
      if (r.status !== 200) {
        // A tour added to shows.json after the live build has no page yet:
        // core-data changes ride the next deploy (up to 6h). Listed or in
        // the sitemap means the live build knows it, so a miss is real.
        const known = listed.has(t.id) || sitemap.has(url);
        findings.push({ severity: known || r.status !== 404 ? 'error' : 'warn', code: 'page-status', where: url, message: `HTTP ${r.status}${known ? '' : ' (not in the live build yet?)'}` });
        return;
      }
      let jsonCount = null;
      try { const d = JSON.parse(j.text); jsonCount = Array.isArray(d.rv) ? d.rv.length : null; } catch { /* no public json */ }
      const page = A.parseShowPage(r.text);
      add(A.checkShowPage({
        url, page, show: t, parent: byId.get(t.tourOf), schedule: schedules[t.id], tickets: tickets[t.id] || [], todays,
        listed: listed.has(t.id), inSitemap: sitemap.has(url), listReviewCount: listed.get(t.id)?.reviewCount ?? null, jsonReviewCount: jsonCount,
        cityPages: cityLinks ? showCityPages : null,
        cityPagesPrev: cityLinks ? showCityPagesPrev : null,
      }));
      for (const k of ['poster', 'thumbnail']) {
        const src = t.images && t.images[k];
        if (src && src.startsWith('/')) {
          const st = await imageStatus(`${BASE}${src}`);
          if (st !== 200) findings.push({ severity: 'error', code: 'image-broken', where: url, message: `${k} ${src} returns ${st}` });
        }
      }
    });

    // 5. Every city page.
    await pool(Array.from(pagesToCheck.values()), 6, async c => {
      const url = `/tours/${c.slug}`;
      const r = await fetchText(`${BASE}${url}`);
      pagesChecked++;
      if (r.status !== 200) { findings.push({ severity: 'error', code: 'city-page-status', where: url, message: `HTTP ${r.status} (data says ${c.city} has a page)` }); return; }
      add(A.checkCityPage({ url, page: A.parseCityPage(r.text), expected: c, tours, schedules, tickets, todays, inSitemap: sitemap.has(url), localShows }));
    });

    mobilePaths = [listUrl, ...tours.map(t => `/show/${t.slug || t.id}`), ...Array.from(pagesToCheck.keys()).map(s => `/tours/${s}`)];
  }
  return { findings, pagesChecked, cityCount, mobilePaths, tourCount: tours.length };
}

async function imageStatus(url) {
  let status = 0;
  for (let n = 0; n < 3 && (status === 0 || status >= 500 || status === 429); n++) {
    if (n) await new Promise(r => setTimeout(r, 2000 * n));
    status = await fetch(url, { signal: AbortSignal.timeout(60000), method: 'HEAD' }).then(r => r.status, () => 0);
  }
  return status;
}

function loadData() {
  const showsFile = readJson('data/shows.json');
  return {
    shows: showsFile.shows || showsFile,
    hubs: readJson('data/city-hubs.json').hubs || {},
    schedules: readJson('data/tour-schedules.json').tours || {},
    tickets: readJson('data/tour-tickets.json').tours || {},
    artAttempts: (() => { try { return readJson('data/tour-art-attempts.json'); } catch { return {}; } })(),
  };
}

async function main() {
  const { findings, pagesChecked, cityCount, mobilePaths, tourCount } = await auditTourPages({
    data: loadData(), fetchText, imageStatus, base: BASE, today, dataOnly: !!args['data-only'], cityLinks: args['city-links'] !== 'off',
  });
  // 6. Mobile overflow.
  if (args.mobile && mobilePaths.length) {
    const mo = await mobileOverflow(mobilePaths);
    if (mo.skipped) findings.push({ severity: 'error', code: 'mobile-skipped', where: 'mobile', message: mo.skipped });
    for (const r of mo.results || []) {
      findings.push(r.error
        ? { severity: 'warn', code: 'mobile-load-failed', where: r.path, message: r.error.slice(0, 160) }
        : { severity: 'error', code: 'mobile-overflow', where: r.path, message: `scrollWidth ${r.sw} > ${r.vw} at 390px: ${r.offenders.join('; ')}` });
    }
  }

  const errors = findings.filter(f => f.severity === 'error');
  const warns = findings.filter(f => f.severity === 'warn');
  const byCode = {};
  for (const f of findings) byCode[`${f.severity}:${f.code}`] = (byCode[`${f.severity}:${f.code}`] || 0) + 1;
  if (args.json) fs.writeFileSync(String(args.json), JSON.stringify({ base: BASE, today, pagesChecked, cityPages: cityCount, tours: tourCount, errors: errors.length, warnings: warns.length, byCode, findings }, null, 2));

  console.log(`Tour audit ${BASE} as of ${today}: ${tourCount} tours, ${cityCount} city pages, ${pagesChecked} pages fetched`);
  console.log(`${errors.length} error(s), ${warns.length} warning(s)`);
  for (const [k, n] of Object.entries(byCode).sort()) console.log(`  ${k} ×${n}`);
  if (!args.summary) {
    for (const f of [...errors, ...(args.warnings ? warns : [])]) console.log(`${f.severity.toUpperCase()} ${f.code} ${f.where}: ${f.message}`);
    if (!args.warnings && warns.length) console.log('(add --warnings to list warnings)');
  }
  if (args.alert) {
    const runContext = process.env.GITHUB_RUN_ID ? {
      runId: process.env.GITHUB_RUN_ID,
      runUrl: process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
    } : {};
    let previousCodes = null;
    try { previousCodes = new Set(JSON.parse(fs.readFileSync(LAST_CODES_FILE, 'utf8')).codes); } catch { /* first run: file at once */ }
    const { alerts, pending, codes, alertDispatchFailed } = await A.runAlerts({ findings, router: require('./lib/owner-alert-router'), runContext, previousCodes });
    for (const a of alerts) console.log(`  [alert] ${a.conditionKey} -> ${a.action}${a.linearIdentifier ? ` (${a.linearIdentifier})` : ''}${a.dispatchOk ? '' : ' DISPATCH FAILED'}`);
    for (const c of pending) console.log(`  [alert] ${A.CONDITION_PREFIX}${c} -> waiting for a second run`);
    fs.mkdirSync(path.dirname(LAST_CODES_FILE), { recursive: true });
    fs.writeFileSync(LAST_CODES_FILE, JSON.stringify({ updatedAt: new Date().toISOString(), base: BASE, codes }, null, 2) + '\n');
    process.exit(alertDispatchFailed ? 3 : 0);
  }
  process.exit(errors.length ? 1 : 0);
}

if (require.main === module) main().catch(e => { console.error(e instanceof AuditUnrunnable ? e.message : e.stack || e.message); process.exit(2); });

module.exports = { auditTourPages, AuditUnrunnable };
