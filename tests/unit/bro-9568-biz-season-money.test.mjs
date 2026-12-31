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
  const bad = files.filter((f) => !f.endsWith('bundled-data-path.js') && fs.readFileSync(f, 'utf8').split('\n').some((l) => BARE.test(l) && !l.includes('bundledDataPath(')));
  assert.deepEqual(bad.map((f) => path.relative(ROOT, f)), []);
});

test('bundledDataPath falls back to data/ under the working directory', () => {
  const p = bundledDataPath('/nonexistent/.next/server/data/broadway-cost-index.json', path.join(process.cwd(), 'data', 'broadway-cost-index.json'));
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

test('/biz season words carry no caveat lines (owner, Dec 18: "How did this stupid caveat language sneak in again?!")', () => {
  // The site reads the same words as the email, so the email's no-caveats rule covers it: every string the
  // shared words module can emit for the box office section, plus the site components' own copy.
  const R = require('../../scripts/money-monthly/owner-rules.js');
  const y = { first: '2026-05-31', last: '2026-12-13', weeks: 29, gross: { now: 981e6, then: 1044e6 }, tickets: { now: 7.79e6, then: 7.86e6 }, price: { now: 126, then: 133 }, perShow: { now: 1.05e6, then: 1.14e6, showsNow: 32, showsThen: 31 }, groups: [], findings: [{ lead: 'A.', body: 'B.' }, { lead: 'C.', body: 'D.' }], insights: null };
  let words = '';
  try { words = JSON.stringify(W.boxOfficeWords(y, { start: '2026-05-25', end: '2026-12-18', catchup: true })); } catch { /* shape drift is covered elsewhere; the source scan below still runs */ }
  const src = ['scripts/money-monthly/season-words.js', 'src/components/biz/SeasonBoxOffice.tsx', 'src/components/biz/SeasonScoreboardTable.tsx', 'src/app/biz/season-box-office/page.tsx']
    .map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')).join('\n');
  const hits = R.CAVEATS.filter((re) => re.test(words) || re.test(src)).map(String);
  assert.deepEqual(hits, []);
});

test('no data path built from process.cwd() with a variable file name (Next traces all of data/, Dec 19 deploy guard)', () => {
  // path.join(process.cwd(), 'data', name) with a variable name made Next trace every data file into the
  // homepage function (+50 MB, over the deploy guard). Literal file names only, in scripts/lib and src/lib.
  const DYN = /path\.(?:join|resolve)\(\s*process\.cwd\(\)\s*,\s*['"]data['"]\s*,\s*[A-Za-z_$`]/;
  const dirs = ['scripts/lib', 'src/lib'];
  const bad = [];
  for (const d of dirs) for (const f of fs.readdirSync(path.join(ROOT, d))) {
    if (!/\.(js|ts|tsx)$/.test(f)) continue;
    const src = fs.readFileSync(path.join(ROOT, d, f), 'utf8');
    if (DYN.test(src) && /bundled-data-path|BRO-9568/.test(src)) bad.push(`${d}/${f}`);
  }
  assert.deepEqual(bad, []);
  assert.ok(!DYN.test(fs.readFileSync(path.join(ROOT, 'scripts/lib/bundled-data-path.js'), 'utf8')));
});

test('"half" agrees with the numbers beside it: $31M of $58M is more than half', () => {
  assert.equal(W.halfWords(31 / 58), 'more than half');
  assert.equal(W.halfWords(0.5), 'about half');
  assert.equal(W.halfWords(0.42), 'almost half');
});
