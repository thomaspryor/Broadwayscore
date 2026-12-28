#!/usr/bin/env node
'use strict';
/**
 * Builds the owner's dashboard once a day (BRO-9749, .github/workflows/ceo-dashboard.yml) for
 * /admin/dashboard. The output is private: it goes to the core-data repo, never to this one.
 *
 *   node scripts/build-ceo-dashboard.js --data=/tmp/core-data-checkout --out=ceo-dashboard.json [--skip-if-current]
 *
 * Website analytics, orders and accounts are required: without one, nothing is written and the last
 * page stays (exit 1). Every other source falls back to its last good answer, dated on the page. One
 * that has been failing for more than 3 days is named in <out>.stale, so the workflow can fail loudly
 * AFTER publishing. This log is public: source names and fixed codes only.
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const S = require('./lib/ceo-dashboard/sources');
const crypto = require('crypto');
const M = require('./lib/ceo-dashboard/model');
const { buildView, SOURCE_NAMES } = require('./lib/ceo-dashboard/view');
const { costWeekModel, socialModel, socialSection } = require('./lib/ceo-dashboard/owner-reports');
const { windowFor, addDays, dayIndex, nyDay } = require('./lib/ceo-dashboard/dates');

const PAYLOAD = 'analytics/ceo-dashboard.json';
const SOCIAL = 'analytics/social-history.json';
const STALE_DAYS = 3;
const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { if (fallback !== undefined) return fallback; throw e; } };
/** Our own short codes pass; a provider's text (which can carry a person's data) never does. */
const code = (e) => (/^(no \w+( \w+)?|HTTP \d{3}|query \w+( came back (empty|cut short))?|too few days|out of date|took too long|incomplete|unreadable list)$/.test(e && e.message) ? e.message : 'failed');

/** Emails, account ids and visitor ids must never reach the page. */
function privacyProblem(text) {
  if (/[\w.+-]+@[\w-]+\.[a-z]{2,}/i.test(text)) return 'an email address';
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i.test(text)) return 'an id';
  if (/\d{15,}/.test(text.replace(/\d*\.\d+/g, ''))) return 'a long number';
  return /NaN|Infinity|\bundefined\b/.test(text) ? 'a broken number' : null;
}

/** Runs each optional source. Good answers replace the kept copy; a failure leaves it, marked not fresh. */
async function refresh(jobs, cache, today, log) {
  const aux = {}; const kept = {};
  await Promise.all(Object.entries(jobs).map(async ([name, run]) => {
    try {
      const data = await run(cache[name] && cache[name].data);
      if (data == null) throw new Error('no data');
      kept[name] = { asOf: today, data }; aux[name] = { ...kept[name], fresh: true };
    } catch (e) {
      log(`${name}: ${code(e)}, keeping ${cache[name] ? `the copy from ${cache[name].asOf}` : 'nothing (no earlier copy)'}`);
      if (cache[name]) kept[name] = cache[name];
      // `since` is when it started failing, so a source that never answered also ages.
      kept[name] = { ...(kept[name] || { asOf: null, data: null }), since: (cache[name] && cache[name].since) || today };
      aux[name] = { ...kept[name], fresh: false };
    }
  }));
  return { aux, kept };
}
/** Changes when a cost, a payment or a new weekly social report was saved, so a page built before that is not current. */
function savedStamp(dataDir) {
  const h = crypto.createHash('sha1');
  for (const f of ['expense-ledger.json', 'revenue-ledger.json', 'review-queue.json']) { const l = readJson(path.join(dataDir, 'data/finances', f), []); h.update(JSON.stringify(Array.isArray(l) ? l : l.rows || [])); }
  return h.update(JSON.stringify(readJson(path.join(dataDir, SOCIAL), {}).lastReport || '')).digest('hex').slice(0, 10);
}
const isCurrent = (prev, dataDir, today) => !!prev && prev.day === today && prev.stamp === savedStamp(dataDir) && !Object.values(prev.cache || {}).some((c) => c.since);
/** The saved social report: this week's, or last week's while Monday's email is still on its way. Older ones give way to the daily card. */
function savedSocial(dataDir, end) {
  const r = readJson(path.join(dataDir, SOCIAL), {}).lastReport;
  return r && /^\d{4}-\d\d-\d\d$/.test(r.week) && dayIndex(end) - dayIndex(addDays(r.week, 6)) <= 7 ? r : null;
}
const staleSources = (kept, today) => Object.entries(kept).filter(([, k]) => k.since && dayIndex(today) - dayIndex(k.since) >= STALE_DAYS).map(([n]) => n);

async function build({ now = new Date(), dataDir, auditDir = path.join(__dirname, '../data/audit'), prev = null, log = console.log, src = S }) {
  const win = windowFor(now); const { today, end, yesterday, soFar } = win;
  const raw = readJson(path.join(dataDir, 'shows.json')); const shows = raw.shows || Object.values(raw);
  const owners = [process.env.OWNER_EMAIL, ...readJson(path.join(dataDir, 'analytics/owner-emails.json'), [])].filter((x) => typeof x === 'string');
  const need = async (name, run) => { for (let i = 0; ; i++) try { return await run(); } catch (e) { log(`${name}: ${code(e)}${i ? '' : ', trying again'}`); if (i) throw new Error(`required source: ${name}`); } };

  const { users, ownerIds } = await need('accounts', () => src.gatherUsers(owners));
  const half = addDays(end, 1 - 7 * S.WEEKS); const sixMonths = `${addDays(`${today.slice(0, 7)}-01`, -160).slice(0, 7)}-01`; // reaches 6 months back
  const orders = await need('orders', () => src.gatherOrders(addDays(half < sixMonths ? half : sixMonths, -1), now));
  const site = await need('website', async () => { const s = await src.gatherSite({ end }); if (s.error) throw new Error('failed'); return s; });
  const funnel = await need('funnel', () => src.runQueries(src.funnelQueries(end)));
  const soFarRows = soFar ? (await need('this week', () => src.runQueries({ soFar: src.soFarQuery(yesterday, soFar) }))).soFar : null;
  log('required sources are in');
  const m = M.buildModel({ end, today, site, funnel, orders, users, shows, soFar: soFar ? { rows: soFarRows, yesterday, days: soFar } : null });

  const ledger = (f) => { const l = readJson(path.join(dataDir, 'data/finances', f)); const rows = Array.isArray(l) ? l : l.rows; if (!rows || !rows.length) throw new Error('no rows'); return rows; };
  const report = savedSocial(dataDir, end);
  const { aux, kept } = await refresh({
    money: () => M.moneyModel({ expenses: ledger('expense-ledger.json'), revenue: ledger('revenue-ledger.json'), today }),
    costWeek: () => {
      const usage = fs.readFileSync(path.join(auditDir, 'provider-spend-daily.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      return costWeekModel({ expenses: ledger('expense-ledger.json'), providerDaily: usage, reviewQueue: readJson(path.join(dataDir, 'data/finances/review-queue.json'), []), end, today });
    },
    search: async (known) => M.searchModel(await src.gatherSearch(end, today, known || {}), end),
    emailClicks: () => src.gatherEmailClicks(),
    subscribers: (known) => src.gatherSubscribers(end, known || {}),
    social: () => src.gatherSocial(end),
    // Written by the Monday social email. Still last week's after Monday means that email is not going out.
    ...(report && { socialWeek: () => { if (addDays(report.week, 6) < end && dayIndex(today) - dayIndex(end) > 2) throw new Error('out of date'); const d = socialModel(report); socialSection(d, end); return d; } }),
    app: async () => { const q = await src.runQueries(src.appQueries(end, ownerIds)); return q.days.length ? M.appModel(end, q) : null; }, // no rows at all is a fault, not a quiet app
    appStore: () => src.gatherAppStore(),
  }, (prev && prev.cache) || {}, today, log);
  const scores = await src.gatherScores(m.shows.low.map((r) => r.id));

  // Aggregate locally. Keep operational run data out of public logs, email
  // and the financial ledger, and never carry a stale estimate to a new week.
  const takes = require('./lib/ceo-dashboard/show-takes-usage').readTakesUsage(dataDir, yesterday);
  const coverage = require('./lib/ceo-dashboard/session-coverage').readSessionCoverage(auditDir, yesterday);
  const watch = await require('./lib/ceo-dashboard/traffic-watch').readTrafficWatch(yesterday, src.runQueries);
  const view = buildView({ m, aux, scores, shows, updated: now.toISOString(), takes, coverage, watch });
  const text = JSON.stringify({ version: 1, day: today, stamp: savedStamp(dataDir), generatedAt: now.toISOString(), view, cache: kept }, (k, v) => (typeof v === 'number' && !Number.isInteger(v) ? +v.toFixed(5) : v));
  const problem = privacyProblem(text); if (problem) throw new Error(`refused: the page would hold ${problem}`);
  return { text, stale: staleSources(kept, today), view };
}

/** The shared readers print a provider's own error text. In a public log only our `log` may speak. */
async function muted(run) {
  const kept = {}; for (const k of ['log', 'info', 'warn', 'error']) { kept[k] = console[k]; console[k] = () => {}; }
  try { return await run(kept.log); } finally { Object.assign(console, kept); }
}

async function main(argv = process.argv.slice(2)) {
  const arg = (n) => (argv.find((a) => a.startsWith(`--${n}=`)) || '').slice(n.length + 3);
  const dataDir = arg('data') || '/tmp/core-data-checkout'; const out = arg('out') || 'ceo-dashboard.json';
  const prev = readJson(path.join(dataDir, PAYLOAD), null);
  if (argv.includes('--skip-if-current') && isCurrent(prev, dataDir, nyDay(new Date()))) { console.log('Today’s page is already built and complete.'); return; }
  const { text, stale, view } = await muted((log) => build({ dataDir, prev, log }));
  fs.writeFileSync(out, text);
  if (stale.length) fs.writeFileSync(`${out}.stale`, `${stale.map((s) => SOURCE_NAMES[s] || s).join(', ')}\n`);
  console.log(`Built the page: ${view.sections.length} sections, week to ${view.end}, ${Math.round(text.length / 1024)} KB.`);
}

if (require.main === module) main().catch((e) => { console.error(`::error::dashboard not built (${/^(required source: [\w ]+|refused: .*)$/.test(e.message) ? e.message : 'unexpected error'})`); if (process.env.CI !== 'true') console.error(e); process.exit(1); });

module.exports = { build, isCurrent, muted, refresh, staleSources, privacyProblem, code, PAYLOAD };
