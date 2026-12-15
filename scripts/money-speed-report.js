#!/usr/bin/env node
/**
 * Daily speed report (BRO-9171): per new money fact, hours from the article date to commercial.json.
 * Reads data/money-news-ledger.json, stamps onSiteAt on first sight, prints a table, exits 0 (advisory) and
 * prints ALERT lines for anything over 48h. --no-write skips stamping.
 * --alert (BRO-9377, daily in commercial-pending-daily.yml): files or refreshes one worker card for facts still
 * not on the site after 48h (source date within 14 days) and clears it when none are left. A missing ledger
 * makes no decision, so an outage never closes a real card.
 */
const fs = require('fs');
const path = require('path');
const { MAIN_REPO_ROOT } = require('./lib/repo-root');
const { evaluate, speedAlertRows, ALERT_HOURS } = require('./lib/money-speed');
const { runMain } = require('./lib/run-main');
require('./lib/cli-help').exitOnHelp(module);

function dataPath(f, writable) {
  const local = path.join(__dirname, '..', 'data', f);
  if (writable) return local;
  return fs.existsSync(local) ? local : path.join(MAIN_REPO_ROOT, 'data', f);
}
const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };

async function main() {
  const write = !process.argv.includes('--no-write');
  const ledgerPath = dataPath('money-news-ledger.json', true);
  const ledgerExists = fs.existsSync(ledgerPath);
  const ledger = readJson(ledgerPath, { entries: [] });
  const commercial0 = readJson(dataPath('commercial.json'), {});
  const showsRaw = readJson(dataPath('shows.json'), { shows: [] });
  const merged = {};
  for (const [slug, rec] of Object.entries(commercial0.shows || commercial0)) merged[slug] = { ...rec };
  for (const sh of (showsRaw.shows || showsRaw)) { // closingDate lives on shows.json
    if (!sh || !sh.id || !sh.closingDate) continue;
    merged[sh.id] = { ...(merged[sh.id] || {}), closingDate: sh.closingDate };
  }
  const commercial = { shows: merged };
  const { rows, newlyOnSite, alerts } = evaluate(ledger.entries, commercial.shows || commercial);
  const nowIso = new Date().toISOString();
  if (write && newlyOnSite.length) {
    for (const e of newlyOnSite) e.onSiteAt = nowIso;
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');
  }
  console.log(`money speed report: ${rows.length} fact(s), ${rows.filter(r => r.onSite).length} on site, ${alerts.length} over ${ALERT_HOURS}h`);
  for (const r of rows) console.log(`${r.onSite ? 'LIVE ' : 'WAIT '} ${r.slug} [${r.fields.join(',')}] ${r.hours}h (${r.days}d) ${r.url}`);
  for (const a of alerts) console.log(`ALERT ${a.slug} ${a.fields.join(',')} ${a.onSite ? 'took' : 'still not live after'} ${a.hours}h`);
  if (process.argv.includes('--alert')) {
    if (!ledgerExists) { console.log('alert: no money-news ledger yet, no decision'); return; }
    // A ledger that does not parse, or no commercial.json to compare against, would close a real card or file a
    // false one: make no decision instead.
    const parses = (p) => { try { JSON.parse(fs.readFileSync(p, 'utf8')); return true; } catch { return false; } };
    if (!parses(ledgerPath)) { console.log('alert: money-news ledger does not parse, no decision'); process.exitCode = 1; return; }
    if (!parses(dataPath('commercial.json'))) { console.log('alert: commercial.json missing or unreadable, no decision'); process.exitCode = 1; return; }
    const { buildAuditAlert, routeAuditDecisions } = require('./lib/audit-alert');
    const rows = speedAlertRows(alerts);
    await routeAuditDecisions(buildAuditAlert({
      conditionKey: 'money-speed-over-48h',
      rows,
      title: (n) => `Money news: ${n} fact${n === 1 ? '' : 's'} not on the site after 48 hours`,
      intro: 'The hourly money-news watch logged these facts (data/money-news-ledger.json) and they are still not in commercial.json 48 hours after the article date.',
      hint: 'For each row, check its pending row in data/commercial-pending-review.json: why the verified pass did not apply it (held, failed page check, wrong production). Fix the cause, not the one row. Done when `node scripts/money-speed-report.js --no-write` prints no "still not live" ALERT within 14 days.',
      resolveReason: 'money-speed-over-48h: no fact from the last 14 days is still off the site (older ones age out of this alert)',
    }), 'money-speed-report');
  }
}
module.exports = { main };
if (require.main === module) runMain(main);
