#!/usr/bin/env node
'use strict';
// BRO-9044: read-only report of named review files stamped duplicateOf an --unknown sibling, with the
// reason the existing direction heal (duplicate-direction-heal.js) refuses to flip each one.
// Cloud use: node scripts/cloud-run-script.js --review-texts scripts/lib/duplicate-unknown-keeper-report.js [--show=ID] [--json]
// Prints counts only plus file names (no review text). Never writes.
const fs = require('fs');
const path = require('path');
const { explainFlipVeto } = require('./duplicate-direction-heal');
const { isPlausiblePersonName } = require('./byline-recovery');
const { exitFlushed } = require('./exit-flushed');

const TEXTS = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', '..', 'data', 'review-texts');

function classify(records) {
  const byFile = new Map(records.map((r) => [r.file, r.data]));
  const rows = [];
  for (const { file, data } of records) {
    if (!data || typeof data.duplicateOf !== 'string' || !/--unknown\.json$/.test(data.duplicateOf)) continue;
    if (/--unknown\.json$/.test(file)) continue;
    const winner = byFile.get(data.duplicateOf);
    const named = isPlausiblePersonName(String(data.criticName || '').trim());
    const veto = winner ? explainFlipVeto(data, winner) : 'winner-missing';
    rows.push({ file, winner: data.duplicateOf, named, veto: veto === null ? 'FLIPPABLE' : veto });
  }
  return rows;
}

function main(argv) {
  const only = (argv.find((a) => a.startsWith('--show=')) || '').slice(7);
  if (!fs.existsSync(TEXTS)) { console.error(`ERROR: review texts dir not found: ${TEXTS}`); return 1; }
  const all = [];
  for (const show of fs.readdirSync(TEXTS)) {
    if (only && show !== only) continue;
    const dir = path.join(TEXTS, show);
    let names;
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { continue; }
    const records = [];
    for (const f of names) { try { records.push({ file: f, data: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }); } catch { /* unreadable file: skip */ } }
    for (const r of classify(records)) all.push({ show, ...r });
  }
  const tally = {};
  for (const r of all) tally[`${r.veto}${r.named ? '' : ' (name not plausible)'}`] = (tally[`${r.veto}${r.named ? '' : ' (name not plausible)'}`] || 0) + 1;
  console.log(`total ${all.length}`);
  for (const [k, v] of Object.entries(tally).sort((a, b) => b[1] - a[1])) console.log(`${String(v).padStart(4)}  ${k}`);
  if (argv.includes('--json')) console.log(JSON.stringify(all));
  else for (const r of all) console.log(`${r.veto}\t${r.show}/${r.file}`);
  return 0;
}

if (require.main === module) exitFlushed(main(process.argv.slice(2)));
module.exports = { classify };
