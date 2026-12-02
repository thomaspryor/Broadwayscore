#!/usr/bin/env node
/**
 * live-site-watch.mjs (BRO-8689): daily check of the LIVE site for breakage no code
 * change caused (a data update blanks a show page, posters stop loading, an outside
 * service breaks a page).
 *
 * Visits the key pages at phone (iPhone 15) and desktop (1440) width and checks HTTP 200,
 * no script errors or failed same-origin files, numeric score badges present, top-of-page
 * images loaded, no NaN/undefined text, page not near-blank. A failing page gets a second
 * try after a gap; any good try wins. The checks use absolute floors, not a baseline or a
 * pixel diff, so ordinary score/data movement cannot raise a false alarm.
 *
 * Exit: 0 healthy, 1 something definitely broken, 2 could not tell (bot block, timeout).
 * Flags: --dry-run (print only: no alerts, no ledger writes), --route-alerts (route to the
 * owner alert router), --json=<file>, --shots=<dir> (failure screenshots),
 * --base-url=<url>, --fixture-broken (adds a page that 404s, to prove a non-zero exit),
 * --retry-gap-ms=<ms> (default 60000), --only=<path>.
 *
 * Alerts are advisory: owner-alert-router 'digest' only. To arm (a later change, after ~7
 * days of clean or explained digests): set repo variable LIVE_SITE_WATCH_ARMED=true, add the
 * 'live-site-watch:' prefix to PAGE_WORTHY_PREFIXES with an OWNER_ACTIONS row, and add a
 * consecutive-day rule. Never a broadcast (CLAUDE.md rule 17): routeAlert is transactional.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { devices } from 'playwright';
import { launchChromium, AD_NETWORK_URL_RE } from './lib/visual-capture.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import {
  ALERT_KEYS, PAGE_SPECS, judgeAttempt, combineAttempts, escalateSiteDown, exitCodeFor, plainSentence, isBadSubresource,
} from './lib/live-site-watch.mjs';

const require = createRequire(import.meta.url);
const { exitFlushed } = require('./lib/exit-flushed.js');
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, ...v] = a.replace(/^--/, '').split('=');
  return [k, v.length ? v.join('=') : true];
}));
const BASE = String(args['base-url'] || 'https://broadwayscorecard.com').replace(/\/$/, '');
const STARTED = Date.now();
const DEADLINE_MS = Number(args['deadline-ms'] ?? 13 * 60 * 1000); // leaves room to route the alert inside the 20-min job limit
const RETRY_GAP_MS = Number(args['retry-gap-ms'] ?? 60000);
const BLOCKED_HOSTS = /(^|\.)posthog\.com$|(^|\.)google-analytics\.com$|(^|\.)googletagmanager\.com$|(^|\.)sentry\.io$|(^|\.)clarity\.ms$/;
const VIEWPORTS = [
  { name: 'phone', options: { ...devices['iPhone 15'] } },
  { name: 'desktop', options: { viewport: { width: 1440, height: 900 } } },
];

async function newContext(browser, options) {
  const context = await browser.newContext(options);
  await context.route((u) => BLOCKED_HOSTS.test(u.hostname) || AD_NETWORK_URL_RE.test(u.href) || u.pathname.startsWith('/_vercel/insights') || u.pathname.startsWith('/_vercel/speed-insights'), (r) => r.abort());
  return context;
}

async function collect(context, path) {
  const page = await context.newPage();
  const m = { status: 0, navError: null, pageErrors: [], badSubresources: [], badgeCount: 0, badBadges: [], brokenImages: 0, textLength: 0, badTextSample: '', titleText: '' };
  page.on('pageerror', (e) => m.pageErrors.push(String(e && e.message || e)));
  page.on('response', (r) => {
    const sameOrigin = r.url().startsWith(BASE);
    if (isBadSubresource({ sameOrigin, status: r.status(), url: r.url() }) && r.request().resourceType() !== 'document') m.badSubresources.push(`${r.status()} ${r.url().replace(BASE, '')}`);
  });
  try {
    const resp = await page.goto(BASE + path, { waitUntil: 'load', timeout: 40000 });
    m.status = resp ? resp.status() : 0;
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); // a slow idle is not an outage
    m.titleText = await page.title().catch(() => '');
    if (m.status === 200) {
      const dom = await page.evaluate(() => {
        const text = document.body.innerText || '';
        const badges = [...document.querySelectorAll('.score-badge:not(.score-none)')].map((b) => (b.textContent || '').trim());
        const numeric = badges.filter((t) => /^\d{1,3}$/.test(t) && Number(t) <= 100);
        const vh = window.innerHeight * 2;
        const broken = [...document.images].filter((i) => i.loading !== 'lazy' && i.complete && i.naturalWidth === 0 && i.getBoundingClientRect().top < vh && i.getBoundingClientRect().width > 0 && !/\.svg(\?|$)/i.test(i.currentSrc || i.src) && !/googlesyndication|doubleclick|adtrafficquality|googleadservices|posthog|googletagmanager|google-analytics/.test(i.currentSrc || i.src));
        const bad = text.match(/\bNaN\b|\[object Object\]|\bundefined(?=%|\s*\/\s*100)/);
        return { textLength: text.length, badgeCount: numeric.length, badBadges: badges.filter((t) => !/^\d{1,3}$/.test(t) && !/^[A-F][+-]?$/.test(t) && !/^(NEW|TBD|—|-|\?|N\/A)$/i.test(t) && t.length > 0).slice(0, 3), brokenImages: broken.length, badTextSample: bad ? bad[0] : '' };
      });
      Object.assign(m, dom);
    }
  } catch (e) {
    m.navError = String(e && e.message || e).split('\n')[0].slice(0, 120);
  }
  return { page, m };
}

async function checkPage(browser, vp, spec, shotsDir) {
  const attempts = [];
  for (let n = 1; n <= 2; n++) {
    const context = await newContext(browser, vp.options);
    const slug = spec.path.split('/').filter(Boolean).join('-') || 'home';
    const shot = shotsDir ? `${shotsDir}/${vp.name}-${slug}-try${n}.png` : null;
    const { page, m } = await collect(context, spec.path);
    const a = judgeAttempt(m, spec);
    attempts.push(a);
    if (a.verdict !== 'ok' && a.verdict !== 'inconclusive' && shot && !m.navError) await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
    await context.close();
    if (a.verdict === 'ok') break;
    if (n === 1) await new Promise((r) => setTimeout(r, RETRY_GAP_MS));
  }
  const final = combineAttempts(attempts);
  const stats = attempts[attempts.length - 1].stats;
  const neterr = attempts.every((a) => a.neterr);
  const outage = attempts.every((a) => a.verdict === 'outage' || a.neterr); // any mix of 5xx and no-answer counts as down
  const retried = attempts.slice(0, -1).flatMap((a) => a.problems);
  return { stats, neterr, outage, retried, label: `${spec.label} (${vp.name})`, path: spec.path, viewport: vp.name, ...final, tries: attempts.length };
}

async function recentShowSpec(browser) {
  const context = await newContext(browser, { viewport: { width: 1440, height: 900 } });
  try {
    const page = await context.newPage();
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    const href = await page.evaluate(() => { const a = document.querySelector('a[href^="/show/"]'); return a ? a.getAttribute('href') : null; });
    return href ? { path: href, label: 'Show page (from homepage)', minBadges: 0, minText: 1500 } : null;
  } catch { return null; } finally { await context.close(); }
}

async function routeAlerts(results, code, runUrl) {
  const { routeAlert, resolveCondition } = require('./lib/owner-alert-router');
  const armed = process.env.LIVE_SITE_WATCH_ARMED === 'true';
  const disposition = armed ? 'human' : 'digest';
  const url = runUrl || `${BASE}/`;
  if (code === 1) {
    if (!results.some((r) => r.verdict === 'inconclusive')) resolveCondition(ALERT_KEYS.blind, { reason: 'live-site watch could tell' });
    const names = results.filter((r) => r.verdict === 'broken').map((r) => `${r.label}: ${r.problems.join('; ')}`).join('\n');
    await routeAlert({ conditionKey: ALERT_KEYS.broken, title: 'broadwayscorecard.com looks broken', description: `${plainSentence(results)}\n\n${names}`, hint: 'Failure screenshots are in the workflow run artifact.', severity: 'error', disposition, url, cooldownHours: 20 });
    console.log(`alert routed (${disposition}): ${ALERT_KEYS.broken}`);
  } else if (code === 2) {
    const why = results.filter((r) => r.verdict === 'inconclusive').map((r) => `${r.label}: ${r.problems[0]}`).slice(0, 4).join('; ');
    await routeAlert({ conditionKey: ALERT_KEYS.blind, title: 'The daily live-site check could not tell if the site is healthy', description: `${why}. If this repeats, scripts/live-site-watch.mjs needs attention.`, severity: 'warning', disposition: 'digest', url, cooldownHours: 20 });
    console.log(`digest: ${ALERT_KEYS.blind}`);
  } else {
    for (const k of [ALERT_KEYS.broken, ALERT_KEYS.blind]) if (resolveCondition(k, { reason: 'live-site watch passed' })) console.log(`resolved ${k}`);
  }
}

async function main() {
  const dry = Boolean(args['dry-run']);
  const shotsDir = args.shots ? String(args.shots) : null;
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });
  let browser; let results = [];
  browser = await launchChromium(); // a launch failure is a broken watcher: let it crash (exit 3) so the workflow fails loudly
  try {
    const specs = PAGE_SPECS.filter((s) => !args.only || s.path === args.only).slice();
    if (!args.only) { const recent = await recentShowSpec(browser); if (recent && !specs.some((s) => s.path === recent.path)) specs.push(recent); }
    if (args['fixture-broken']) specs.push({ path: '/show/live-site-watch-fixture-does-not-exist', label: 'Fixture (must 404)', minBadges: 0, minText: 0 });
    for (const vp of VIEWPORTS) for (const spec of specs) {
      const label = `${spec.label} (${vp.name})`;
      if (Date.now() - STARTED > DEADLINE_MS) { results.push({ label, path: spec.path, viewport: vp.name, verdict: 'inconclusive', problems: ['skipped: the run hit its time budget before reaching this page'], tries: 0 }); continue; }
      try { results.push(await checkPage(browser, vp, spec, shotsDir)); }
      catch (e) { results.push({ label, path: spec.path, viewport: vp.name, verdict: 'inconclusive', problems: [`the check itself failed: ${String(e && e.message || e).slice(0, 160)}`], tries: 0 }); }
    }
  } catch (e) {
    results.push({ label: 'check', path: '', viewport: '', verdict: 'inconclusive', problems: [`the check itself failed: ${String(e && e.message || e).slice(0, 160)}`], tries: 0 });
  } finally { if (browser) await browser.close().catch(() => {}); }
  results = escalateSiteDown(results);
  const code = exitCodeFor(results);
  for (const r of results) console.log(`${r.verdict.padEnd(12)} ${r.label.padEnd(44)} ${r.problems.join('; ') || (r.stats ? `badges=${r.stats.badges} text=${r.stats.text}` : '')}${r.retried && r.retried.length ? `  [first try: ${r.retried.join('; ')}]` : ''}`);
  console.log(`exit ${code} (${dry ? 'dry-run' : 'live'})`);
  if (args.json) writeFileSync(String(args.json), JSON.stringify({ checkedAt: new Date().toISOString(), base: BASE, code, results }, null, 2) + '\n');
  if (args['route-alerts'] && !dry) {
    const runUrl = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null;
    await routeAlerts(results, code, runUrl);
  }
  return code;
}

if (isMainModule(import.meta.url)) main().then((c) => exitFlushed(c), (e) => { console.error(`live-site-watch crashed: ${e && e.stack || e}`); exitFlushed(3); });
