#!/usr/bin/env node
/**
 * check-404-watch.js (BRO-7236)
 *
 * Daily watch on real 404 traffic, read from Vercel request logs. Search Console's
 * "Not found (404)" email on 2026-11-09 was the first sign that 1,287 pages linked to
 * missing /theater/ pages (BRO-7229); nothing on our side watched for it.
 *
 * ADVISORY: findings go to the owner digest (never an email, never a broadcast) through
 * owner-alert-router, and the script never blocks a deploy. The one thing that must be loud
 * is a blind watcher: a failed fetch exits 3 so the workflow fails and notify-failure runs.
 *
 * Usage:
 *   node scripts/check-404-watch.js [--hours=24] [--dry-run] [--route-alerts] [--json=out.json]
 *     [--route-flood-alert=60]
 * Needs VERCEL_TOKEN. Exit: 0 ran (findings, if any, are in the summary/alerts), 3 could not read the logs.
 *
 * The request-logs endpoint ignores `page=`: every page returns the newest rows. Paging walks
 * the window backwards instead (endDate = oldest timestamp seen), deduping by requestId.
 */
'use strict';
// hygiene-help-flag-ok: network calls live in fetchPage(), reached only from main() after its hasHelpFlag check

const fs = require('fs');
const { analyze, renderSummary, linkedPaths, pageLinksTo, deadLinkCandidates, safe, ROUTE_FLOOD_ALERT } = require('./lib/four-oh-four-watch');
const { exitFlushed } = require('./lib/exit-flushed');
const { hasHelpFlag } = require('./lib/cli-help.js');

const PROJECT_ID = 'prj_wmBnDUrCQCwabIAYPbnMiIP3wg15'; // Broadway Scorecard (see vercel-deploy.yml)
const DEFAULT_TEAM = 'team_zvgatcxkXdPbfhtHQMOnjpXo';
const MAX_PAGES = 120;
const ALERT_KEYS = Object.freeze({ nullSlug: '404-watch:null-slug', flood: '404-watch:route-flood', deadLink: '404-watch:dead-link' });

function parseArgs(argv) {
  const out = { hours: 24, dry: false, routeAlerts: false, json: null, floodAlert: ROUTE_FLOOD_ALERT };
  for (const a of argv) {
    if (a.startsWith('--hours=')) out.hours = Math.max(1, parseInt(a.slice(8), 10) || 24);
    else if (a === '--dry-run') out.dry = true;
    else if (a === '--route-alerts') out.routeAlerts = true;
    else if (a.startsWith('--json=')) out.json = a.slice(7);
    else if (a.startsWith('--route-flood-alert=')) out.floodAlert = parseInt(a.slice(20), 10) || ROUTE_FLOOD_ALERT;
  }
  return out;
}

async function fetchPage({ token, team, startMs, endMs, fetchImpl }) {
  const url = `https://api.vercel.com/v1/projects/${PROJECT_ID}/request-logs?ownerId=${team}&teamId=${team}`
    + `&startDate=${startMs}&endDate=${endMs}&statusCode=404`;
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000) });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.fatal = true; throw e; }
      const body = await res.json();
      if (!body || !Array.isArray(body.rows) || typeof body.hasMoreRows !== 'boolean') { const e = new Error('unexpected response shape (need rows array and boolean hasMoreRows)'); e.fatal = true; throw e; }
      return body;
    } catch (e) {
      lastErr = e;
      if (e.fatal || attempt === 3) break;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  throw lastErr;
}

// Walks the window newest to oldest. -> { rows, truncated, pages }
async function fetchAll({ token, team = DEFAULT_TEAM, hours = 24, now = Date.now(), maxPages = MAX_PAGES, fetchImpl = fetch }) {
  const startMs = now - hours * 3600 * 1000;
  let endMs = now;
  const rows = []; const seen = new Set();
  for (let pages = 1; pages <= maxPages; pages++) {
    const body = await fetchPage({ token, team, startMs, endMs, fetchImpl });
    let fresh = 0; let oldest = Infinity;
    for (const r of body.rows) {
      const t = Date.parse(r.timestamp);
      if (Number.isFinite(t) && t < oldest) oldest = t;
      if (seen.has(r.requestId)) continue;
      seen.add(r.requestId); rows.push(r); fresh++;
    }
    if (!body.hasMoreRows) return { rows, truncated: false, pages };
    // No progress means the cursor cannot advance: stop and say the result is incomplete.
    if (fresh === 0 || !Number.isFinite(oldest) || oldest >= endMs) return { rows, truncated: true, pages };
    endMs = oldest; // rows sharing the oldest millisecond are re-read and deduped by requestId
  }
  return { rows, truncated: true, pages: maxPages };
}

const SITE = 'https://broadwayscorecard.com';
const MAX_DEAD_LINK_CHECKS = 80;

async function readPage(path, fetchImpl) {
  try {
    const res = await fetchImpl(`${SITE}${path}`, { headers: { 'user-agent': 'BroadwayScorecard/1.0 404-watch' }, signal: AbortSignal.timeout(15000) });
    return { status: res.status, html: await res.text() };
  } catch { return { status: 0, html: '' }; }
}

/**
 * Keeps the suspects that are dead links right now: our page still shows the link and the address still 404s.
 * The cap is on pages read, not on suspects: a scanner sends hundreds of made-up addresses with one page as referer, and
 * reading that page once rules them all out. unread counts suspects that could not be judged, so the caller never clears
 * an alert on a partial check.
 */
async function confirmDeadLinks(candidates, { fetchImpl = fetch, max = MAX_DEAD_LINK_CHECKS } = {}) {
  const found = []; let unread = 0;
  const byPage = new Map();
  for (const c of candidates) (byPage.get(c.page) || byPage.set(c.page, []).get(c.page)).push(c);
  const each = async (items, fn) => { const q = [...items]; await Promise.all(Array.from({ length: 8 }, async () => { while (q.length) await fn(q.shift()); })); };
  const pages = [...byPage];
  for (const [, cs] of pages.slice(max)) unread += cs.length;
  const shown = [];
  await each(pages.slice(0, max), async ([page, cs]) => {
    const { status, html } = await readPage(page, fetchImpl);
    if (status === 404) return; // the page itself is gone, and its links with it
    if (status !== 200) { unread += cs.length; return; }
    const links = linkedPaths(html);
    shown.push(...cs.filter((c) => pageLinksTo(html, c.path, links)));
  });
  const byPath = new Map();
  for (const c of shown) (byPath.get(c.path) || byPath.set(c.path, []).get(c.path)).push(c);
  const paths = [...byPath];
  for (const [, cs] of paths.slice(max)) unread += cs.length;
  await each(paths.slice(0, max), async ([path, cs]) => {
    const { status } = await readPage(path, fetchImpl);
    if (status === 404) found.push(...cs);
    else if (!status || status >= 500 || status === 429) unread += cs.length;
  });
  found.sort((a, b) => a.path.localeCompare(b.path) || a.page.localeCompare(b.page));
  return { found, checked: candidates.length, unread };
}

/** PURE. Today's suspects plus the links the open alert already named: nobody clicking one for a day does not fix it. */
function withKnownDeadLinks(candidates, condition) {
  const known = condition && condition.status === 'open' && Array.isArray(condition.deadLinks) ? condition.deadLinks : [];
  const have = new Set(candidates.map((c) => `${c.path} ${c.page}`));
  return [...known.filter((k) => k && k.path && k.page && !have.has(`${k.path} ${k.page}`)).map((k) => ({ path: k.path, page: k.page, hits: 0 })), ...candidates];
}

async function routeAlerts(result, meta, runUrl) {
  const canResolve = !meta.truncated; // a partial read can miss a live problem, so it never clears one
  const { routeAlert, resolveCondition, patchCondition } = require('./lib/owner-alert-router');
  const url = runUrl || 'https://broadwayscorecard.com/';
  const nullAlert = result.alerts.find((a) => a.kind === 'null-slug');
  if (nullAlert) {
    const lines = nullAlert.paths.slice(0, 8).map((p) => `${p.path} (${p.hits} hits)`).join('\n');
    await routeAlert({
      conditionKey: ALERT_KEYS.nullSlug,
      title: 'Visitors may be landing on missing pages from broken links',
      description: `Missing-page requests were seen for addresses with "null" or "undefined" in them (likely a link built from a missing value, though a bot can request these directly). Pages affected: ${nullAlert.routes.join(', ')}.\n\n${lines}`,
      hint: 'The run summary lists every path and its page type. Find the link or code that builds a slug from a missing value.',
      severity: 'warning', disposition: 'digest', url, cooldownHours: 20,
    });
    console.log(`digest: ${ALERT_KEYS.nullSlug}`);
  } else if (canResolve && resolveCondition(ALERT_KEYS.nullSlug, { reason: '404 watch saw no null-slug paths' })) console.log(`resolved ${ALERT_KEYS.nullSlug}`);
  const dead = result.deadLinks;
  if (dead && dead.found.length) {
    await routeAlert({
      conditionKey: ALERT_KEYS.deadLink,
      title: 'Links on our own pages lead to missing pages',
      description: dead.found.slice(0, 15).map((d) => `${safe(d.page)} links to ${safe(d.path)}, which does not exist`).join('\n'),
      hint: 'Each was checked live: the page shows the link and the address answers 404. Fix the code that builds the link so it only links to pages that exist.',
      severity: 'warning', disposition: 'digest', url, cooldownHours: 20,
    });
    patchCondition(ALERT_KEYS.deadLink, { deadLinks: dead.found.slice(0, 50).map(({ path, page }) => ({ path, page })) });
    console.log(`digest: ${ALERT_KEYS.deadLink}`);
  } else if (dead && canResolve && !dead.unread && resolveCondition(ALERT_KEYS.deadLink, { reason: '404 watch confirmed no dead link on our own pages' })) console.log(`resolved ${ALERT_KEYS.deadLink}`);
  const floods = result.alerts.filter((a) => a.kind === 'route-flood');
  if (floods.length) {
    await routeAlert({
      conditionKey: ALERT_KEYS.flood,
      title: 'A burst of missing pages in one section of the site',
      description: floods.map((f) => `${f.route}: ${f.distinct} different missing addresses (e.g. ${f.samples.slice(0, 3).join(', ')})`).join('\n'),
      hint: 'Could be a crawler guessing addresses or a real batch of dead links (BRO-7229 was the latter).',
      severity: 'warning', disposition: 'digest', url, cooldownHours: 20,
    });
    console.log(`digest: ${ALERT_KEYS.flood}`);
  } else if (canResolve && resolveCondition(ALERT_KEYS.flood, { reason: '404 watch saw no route floods' })) console.log(`resolved ${ALERT_KEYS.flood}`);
}

/** The dead-link alert as last saved, or null. An unreadable ledger only means no link is carried over. */
function openDeadLinkCondition() {
  try { return require('./lib/owner-alert-router').loadLedger().conditions[ALERT_KEYS.deadLink] || null; } catch { return null; }
}

async function main(argv = process.argv.slice(2), env = process.env) {
  if (hasHelpFlag(argv)) {
    console.log('Usage: node scripts/check-404-watch.js [--hours=24] [--dry-run] [--route-alerts] [--json=out.json] [--route-flood-alert=60]\nNeeds VERCEL_TOKEN. Exit 0 ran, 3 could not read the logs.');
    return 0;
  }
  const args = parseArgs(argv);
  const token = env.VERCEL_TOKEN;
  if (!token) { console.error('404-watch: VERCEL_TOKEN is not set'); return 3; }
  let fetched;
  try {
    fetched = await fetchAll({ token, team: env.VERCEL_TEAM_ID || DEFAULT_TEAM, hours: args.hours });
  } catch (e) {
    console.error(`404-watch: could not read the request logs: ${e.message}`);
    return 3;
  }
  const home = await readPage('/', fetch);
  const homeLinks = home.status === 200 ? linkedPaths(home.html) : null;
  const result = analyze(fetched.rows, { routeFloodAlert: args.floodAlert, homeLinks: homeLinks && homeLinks.size ? homeLinks : null });
  result.deadLinks = await confirmDeadLinks(withKnownDeadLinks(deadLinkCandidates(fetched.rows), openDeadLinkCondition()));
  const meta = { windowLabel: `last ${args.hours}h`, truncated: fetched.truncated, pages: fetched.pages };
  const md = renderSummary(result, meta);
  console.log(md);
  console.log(`pages fetched: ${fetched.pages}${fetched.truncated ? ' (INCOMPLETE: page cap or stalled cursor)' : ''}`);
  if (env.GITHUB_STEP_SUMMARY) { try { fs.appendFileSync(env.GITHUB_STEP_SUMMARY, md); } catch { /* summary is a convenience */ } }
  if (args.json) fs.writeFileSync(args.json, JSON.stringify({ meta, ...result }, null, 2));
  if (args.routeAlerts && !args.dry) {
    const runUrl = env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : null;
    await routeAlerts(result, meta, runUrl);
  }
  return 0;
}

if (require.main === module) main().then((c) => exitFlushed(c), (e) => { console.error(`404-watch crashed: ${e && e.stack || e}`); exitFlushed(3); });

module.exports = { confirmDeadLinks, withKnownDeadLinks, fetchAll, parseArgs, ALERT_KEYS };
