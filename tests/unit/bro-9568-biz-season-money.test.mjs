// BRO-9568: /biz shows the money email's season table and season box office, built by the email's own
// builder, with Tom's no-caveat rule. These guard the parts a future edit could quietly undo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const W = require('../../scripts/money-monthly/season-words.js');
const { bundledDataPath } = require('../../scripts/lib/bundled-data-path.js');

// Every module the season panel loads, by following its relative require() calls.
function requireGraph(entry) {
  const seen = new Set(); const stack = [entry];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      let p = path.resolve(path.dirname(f), m[1]);
      if (!p.endsWith('.js') && !p.endsWith('.json')) p += '.js';
      if (p.endsWith('.js') && fs.existsSync(p)) stack.push(p);
    }
  }
  return [...seen];
}

test('the Next build can find every data file the season panel reads (no bare __dirname data paths)', () => {
  // Under webpack __dirname is .next/server/..., so a bare __dirname/../../data path reads nothing:
  // last season's "paid back by this date" showed n/a on /biz until cost-for-week.js used bundledDataPath.
  const files = requireGraph(path.join(ROOT, 'scripts/money-monthly/season-panel.js'));
  assert.ok(files.length > 10, `walked only ${files.length} files`);
  // Any __dirname-relative path into data/: path.join/resolve(__dirname, '..', '..', 'data'...), '../../data/x', or string concatenation.
  const BARE = /path\.(?:join|resolve)\(\s*__dirname\s*,[^)]*['"](?:\.\.\/)*data\b|__dirname\s*\+\s*['"][^'"]*\/data\//;
  const bad = files.filter((f) => BARE.test(fs.readFileSync(f, 'utf8')) && !f.endsWith('bundled-data-path.js'));
  assert.deepEqual(bad.map((f) => path.relative(ROOT, f)), []);
});

test('bundledDataPath falls back to data/ under the working directory', () => {
  const p = bundledDataPath('broadway-cost-index.json', '/nonexistent/.next/server/chunks');
  assert.equal(p, path.join(process.cwd(), 'data', 'broadway-cost-index.json'));
});

test('season table: rows add up to the shows opened, and money columns read as estimates', () => {
  const board = (o) => ({ season: '2026-27', total: 5, recouped: [{}], lost: [{}], closedPending: 0, running: 3, runningClosing: 2, capital: { raised: 50e6, missing: 0, returned: 10e6, returnedUnknown: 0 }, ...o });
  const w = W.scoreboardWords(board(), board({ season: '2025-26', total: 6, running: 4 }), board({ season: '2025-26', asOf: '2025-12-18', returnedUnknown: 1, capital: { raised: 40e6, missing: 0, returned: 5e6, returnedUnknown: 1 } }), { shows: [27, 29], capital: [325e6, 341e6] });
  assert.deepEqual(w.rows.map((r) => r.label), ['Commercial shows opened', 'Recouped', 'Closed, not recouped', 'Closed, result not in yet', 'Running, closing date set', 'Running, no closing date']);
  assert.deepEqual(w.columns.map((c) => c.lines.join(' ')), ['2026-27 so far', '2025-26 by Dec 18', '2025-26 whole season']);
  assert.deepEqual(w.capital[0].values, ['~$50M', '~$40M', '~$50M']);
  assert.equal(w.capital[1].values[1], null, 'a past paid-back figure we cannot replay reads n/a');
  assert.deepEqual(w.projection.map((t) => t.value), ['27–29', '~$325–340M']);
  assert.throws(() => W.scoreboardWords(board({ running: 9 }), null, null), /add to/);
});

test('/biz: the season table opens the page and the six explainer blocks stay cut (owner rule, Dec 18)', () => {
  const page = fs.readFileSync(path.join(ROOT, 'src/app/biz/page.tsx'), 'utf8');
  assert.ok(page.indexOf('biz-season-table') < page.indexOf('Season by Season'), 'season table comes before Season by Season');
  assert.ok(page.indexOf('biz-season-table') < page.indexOf('<DesignationChips />'), 'chips sit below the season table');
  for (const gone of ['ESTIMATE_SOURCES_NOTE', 'League grosses as published by', 'SeasonComparisonTable', 'How many commercial shows paid back their investors, how much money went in']) {
    assert.ok(!page.includes(gone), `/biz still has: ${gone}`);
  }
  assert.match(page, /notes=\{false\} \/>[\s\S]*WhoRecoupsCard findings=\{recoupFindings\} notes=\{false\}/);
  assert.match(page, /<MixCard [^>]*notes=\{false\}/);
  assert.ok(!fs.readFileSync(path.join(ROOT, 'src/components/biz/MarketPulse.tsx'), 'utf8').includes('Ranked by the dollar change'));
});

test('season panel copes with sparse data: no grosses, no shows this season, or a profitability display that throws', () => {
  const { buildSeasonPanel } = require(path.join(ROOT, 'scripts/money-monthly/season-panel.js'));
  // Nothing on file at all: no table, no box office, no throw (the page shows its fallback line).
  const empty = buildSeasonPanel({ commercial: {}, shows: [], grosses: null, grossesHistory: null, today: '2026-12-18' });
  assert.equal(empty.season, '2026-27');
  assert.equal(empty.box, null);
  // A season with weeks on file but no shows, and a profitOf that throws for every show.
  const weeks = { '2026-12-13': { shows: {} }, '2025-12-14': { shows: {} } };
  const r = buildSeasonPanel({ commercial: { x: { designation: 'Windfall' } }, shows: [{ id: 'x', slug: 'x', title: 'X', openingDate: '2026-10-01', status: 'open' }], grosses: { shows: {} }, grossesHistory: { weeks }, today: '2026-12-18', profitOf: () => { throw new Error('boom'); } });
  assert.equal(r.season, '2026-27');
  if (r.scoreboard) assert.ok(Array.isArray(r.scoreboard.rows));
});
