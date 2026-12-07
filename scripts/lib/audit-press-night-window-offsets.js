#!/usr/bin/env node
'use strict';
// BRO-8907: advisory audit. The press-night window is defined once in scripts/lib/press-night-clock.js (WINDOWS). This lists
// any other file under scripts/ that defines its own press-night window constant, so a new one shows up in review.
// Existing definitions are the baseline (each is a different question than "protect tonight", tracked for BRO-8902/8903
// to fold in where they should). Advisory: exit 0 unless --strict, and --strict fails only on NEW files vs the baseline.
//   node scripts/lib/audit-press-night-window-offsets.js [--strict] [--json]
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const OWNER = 'scripts/lib/press-night-clock.js';
// A named window edge, or a literal hour/ms offset next to an embargo reference on the same line.
const DEF_RE = /\b(?:const|let|var)\s+(?:WINDOW_(?:BEFORE|AFTER)_(?:MIN|MS)|PROTECT_(?:BEFORE|AFTER)_(?:MIN|MS)|FREEZE_(?:BEFORE|AFTER)_(?:MIN|MS)|EMBARGO_(?:BEFORE|AFTER)_(?:MIN|MS))\b/;
const LITERAL_RE = /(?:embargo\w*|\be)\s*[-+]\s*\d+\s*\*\s*(?:3600000|3600 \* 1000|60 \* 60 \* 1000)|(?:3600000|60 \* 60 \* 1000)\s*\*\s*\d+[^\n]*embargo/i;
const BASELINE = new Set([
  'scripts/lib/opening-night-lane/lane-only-markets.js',
  'scripts/lib/press-night-runs.js',
  'scripts/lib/poller-dispatch-plan.js',
  'scripts/lib/opening-window-backoff.js',
  'scripts/lib/press-night-record.js', // probe full-window slack (embargo +6h), a probe-only question
]);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(js|mjs)$/.test(e.name) && !/\.test\.(js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

function scan(files = walk(path.join(ROOT, 'scripts'))) {
  const hits = [];
  for (const f of files) {
    const rel = path.relative(ROOT, f).split(path.sep).join('/');
    if (rel === OWNER || rel === 'scripts/lib/audit-press-night-window-offsets.js') continue;
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((l, i) => { if (!/^\s*(\/\/|\*)/.test(l) && !/\bWINDOWS\./.test(l) && (DEF_RE.test(l) || LITERAL_RE.test(l))) hits.push({ file: rel, line: i + 1, text: l.trim().slice(0, 120) }); });
  }
  const files_ = [...new Set(hits.map((h) => h.file))];
  return { hits, files: files_, fresh: files_.filter((f) => !BASELINE.has(f)) };
}

module.exports = { scan, BASELINE, OWNER };

if (require.main === module) {
  const r = scan();
  if (process.argv.includes('--json')) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(`press-night window definitions outside ${OWNER}: ${r.files.length} file(s), ${r.fresh.length} new vs baseline`);
    for (const h of r.hits) console.log(`${BASELINE.has(h.file) ? 'baseline' : 'NEW     '} ${h.file}:${h.line}  ${h.text}`);
  }
  process.exit(process.argv.includes('--strict') && r.fresh.length ? 1 : 0);
}
