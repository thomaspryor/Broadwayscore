'use strict';
// BRO-8932: read-only repeat-rate analysis over SERP ledger rows carrying a query hash (qh).
// Repeat = a billed SD SERP call whose (showId, qh) was already seen within windowHours
// (same script or any script: the key is show+qh, so cross-script repeats count).
// Touches no spend guard; it only reads the ledger.

function isBilledSerp(r) {
  // success:false rows are billed but never cached, so a retry after one is not an avoidable repeat
  return !!(r && r.qh && r.provider === 'scrapingdog' && r.success !== false && Number(r.credits) > 0);
}

function parseLedger(text) {
  const rows = [];
  let badLines = 0;
  for (const l of String(text).split('\n')) {
    if (!l.trim()) continue;
    try { rows.push(JSON.parse(l)); } catch { badLines++; }
  }
  return { rows, badLines };
}

function repeatRateByScript(rows, { windowHours = 24 } = {}) {
  const winMs = windowHours * 3600 * 1000;
  const sorted = rows.filter(isBilledSerp).filter((r) => Number.isFinite(Date.parse(r.ts))).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const lastSeen = new Map();
  const out = {};
  for (const r of sorted) {
    const key = `${r.showId || ''}|${r.qh}`;
    const t = Date.parse(r.ts);
    const prev = lastSeen.get(key);
    const s = out[r.script] || (out[r.script] = { calls: 0, repeats: 0, credits: 0, repeatCredits: 0 });
    s.calls++;
    s.credits += Number(r.credits);
    if (prev !== undefined && t - prev <= winMs) {
      s.repeats++;
      s.repeatCredits += Number(r.credits);
    }
    lastSeen.set(key, t);
  }
  for (const s of Object.values(out)) s.repeatRate = s.calls ? +(s.repeats / s.calls).toFixed(3) : 0;
  return out;
}

module.exports = { isBilledSerp, parseLedger, repeatRateByScript };

if (require.main === module) {
  const fs = require('fs');
  const path = require('path');
  const file = process.argv[2] || path.resolve(__dirname, '..', '..', 'data', 'audit', 'scraper-spend-ledger.jsonl');
  const { rows, badLines } = parseLedger(fs.readFileSync(file, 'utf8'));
  const withQh = rows.filter((r) => r.qh).length;
  const res = repeatRateByScript(rows);
  console.log(`rows ${rows.length}, with qh ${withQh}, malformed lines skipped ${badLines}`);
  for (const [k, v] of Object.entries(res).sort((a, b) => b[1].repeatCredits - a[1].repeatCredits)) {
    console.log(`${k.padEnd(42)} calls=${v.calls} repeats=${v.repeats} rate=${v.repeatRate} credits=${v.credits} repeatCredits=${v.repeatCredits}`);
  }
}
