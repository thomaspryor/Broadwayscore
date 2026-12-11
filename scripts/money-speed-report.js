#!/usr/bin/env node
/**
 * Daily speed report (BRO-9171): per new money fact, hours from the article date to commercial.json.
 * Reads data/money-news-ledger.json, stamps onSiteAt on first sight, prints a table, exits 0 (advisory) and
 * prints ALERT lines for anything over 48h. --no-write skips stamping.
 */
const fs = require('fs');
const path = require('path');
const { MAIN_REPO_ROOT } = require('./lib/repo-root');
const { evaluate, ALERT_HOURS } = require('./lib/money-speed');
const { runMain } = require('./lib/run-main');

function dataPath(f) {
  const local = path.join(__dirname, '..', 'data', f);
  return fs.existsSync(local) ? local : path.join(MAIN_REPO_ROOT, 'data', f);
}
const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };

async function main() {
  const write = !process.argv.includes('--no-write');
  const ledgerPath = dataPath('money-news-ledger.json');
  const ledger = readJson(ledgerPath, { entries: [] });
  const commercial = readJson(dataPath('commercial.json'), {});
  const { rows, newlyOnSite, alerts } = evaluate(ledger.entries, commercial.shows || commercial);
  const nowIso = new Date().toISOString();
  if (write && newlyOnSite.length) {
    for (const e of newlyOnSite) e.onSiteAt = nowIso;
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');
  }
  console.log(`money speed report: ${rows.length} fact(s), ${rows.filter(r => r.onSite).length} on site, ${alerts.length} over ${ALERT_HOURS}h`);
  for (const r of rows) console.log(`${r.onSite ? 'LIVE ' : 'WAIT '} ${r.slug} [${r.fields.join(',')}] ${r.hours}h (${r.days}d) ${r.url}`);
  for (const a of alerts) console.log(`ALERT ${a.slug} ${a.fields.join(',')} ${a.onSite ? 'took' : 'still not live after'} ${a.hours}h`);
}
module.exports = { main };
if (require.main === module) runMain(main);
