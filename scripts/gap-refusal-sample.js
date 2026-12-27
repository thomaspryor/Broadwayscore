#!/usr/bin/env node
// BRO-9521: seeded stratified sample of gap-recovery REFUSALS (false-refusal audit).
// Usage: node scripts/gap-refusal-sample.js [--attempts=path] [--out=path] [--seed=9521]
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs'), os = require('os'), path = require('path');
const arg = (k, d) => (process.argv.find(a => a.startsWith(`--${k}=`)) || '').slice(k.length + 3) || d;
const ATT = arg('attempts', path.join(os.homedir(), '.broadwayscore-state/gap-recovery/attempts.jsonl'));
const OUT = arg('out', 'data/audit/gap-refusal-sample-2026-12.json');
const SINCE = '2026-12-13T06:00:00Z';
let s = Number(arg('seed', 9521)) >>> 0;
const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
// target per stratum; strata with a smaller population are taken whole, shortfall goes to the big two
const STRATA = ['identity_unproven', 'non_review_url', 'wrong_article', 'date_implausible', 'not_materially_longer', 'url_found_unreadable'];
fs.accessSync(ATT, fs.constants.R_OK); // readRows reads a missing ledger as empty
const rows = require('./lib/gap-recovery-ledger').readRows(ATT).filter(r => r.ts >= SINCE.replace('Z', ''));
const pool = {};
for (const st of STRATA) {
  const seen = new Set(); pool[st] = [];
  for (const r of rows.filter(r => r.reason === st)) {
    let url = r.url;
    if (st === 'url_found_unreadable') url = (((r.detail || {}).foundUnreadable || [])[0] || {}).url;
    if (!url) continue;
    const k = r.reviewKey + '|' + url; if (seen.has(k)) continue; seen.add(k);
    pool[st].push({ stratum: st, reviewKey: r.reviewKey, strategy: r.strategy, ts: r.ts, candidateUrl: url, error: r.error || null, detail: st === 'url_found_unreadable' ? ((r.detail || {}).foundUnreadable || [])[0] : undefined });
  }
}
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const TOTAL = 60, base = 10; const take = {}; let short = 0;
for (const st of STRATA) { take[st] = Math.min(base, pool[st].length); short += base - take[st]; }
let left = short;
for (const st of ['not_materially_longer', 'url_found_unreadable']) { const add = Math.min(Math.ceil(left / 2), pool[st].length - take[st]); take[st] += add; left -= add; }
while (Object.values(take).reduce((a, b) => a + b, 0) < TOTAL && pool.url_found_unreadable.length > take.url_found_unreadable) take.url_found_unreadable++;
const sample = []; for (const st of STRATA) sample.push(...shuffle(pool[st]).slice(0, take[st]));
if (fs.existsSync(OUT) && !process.argv.includes('--force')) { console.error(`refusing to overwrite ${OUT} (it carries verdicts); pass --force`); process.exit(2); }
fs.writeFileSync(OUT, JSON.stringify({ bro: 'BRO-9521', seed: Number(arg('seed', 9521)), since: SINCE, population: Object.fromEntries(STRATA.map(k => [k, pool[k].length])), taken: take, sample: sample.map(x => ({ ...x, verdict: null, evidence: null })) }, null, 1) + '\n');
console.log(JSON.stringify({ population: Object.fromEntries(STRATA.map(k => [k, pool[k].length])), take, total: sample.length }));
