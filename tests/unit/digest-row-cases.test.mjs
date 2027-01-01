// BRO-10359: a digest row that lists individual reviews or shows must name them (`items`), so each has its own clock
// (scripts/lib/health-first-seen.js). One that does not says "since Dec 18" about a review that arrived an hour ago, and
// reaches the owner before its repair had a turn: "credited to the wrong outlet" did on 2027-01-01, 13 minutes after the
// review came in; the repair confirmed the credit an hour later.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { plainHealthLine } = require('../../scripts/lib/autonomous-email-render.js');
const { casesOf, dated, driftItems, buildSnapshot } = require('../../scripts/check-cross-outlet-attribution-drift.js');
const { approvedFixDriftResults } = require('../../scripts/lib/approved-fix-drift-health.js');
const { rankReverseDiscoveryBacklog } = require('../../scripts/lib/reverse-discovery-backlog.js');
const { updateFirstSeen, isSettling } = require('../../scripts/lib/health-first-seen.js');

const SRC = fs.readFileSync(new URL('../../scripts/health-check.js', import.meta.url), 'utf8');

/** Rows `{ name, status: 'warn', ... }` whose message counts things ("3 review(s)") but that do not name them. */
function uncased(src) {
  const out = new Set();
  // One block per check: `runCheck(` or a top-level function.
  for (const block of src.split(/\n(?=\s*runCheck\(|function |async function )/)) {
    const nameConst = (block.match(/const name = '([^']+)'/) || [])[1];
    for (const m of block.matchAll(/(?:name: '([^']+)',|\bname,)\s*status: (?:'warn'|status|ranked\.status),([\s\S]{0,400}?)(?:message: `([^`]*(?:`[^`]*`[^`]*)*?)`|\bmessage,)/g)) {
      const name = m[1] || nameConst;
      // A message built beforehand (`message,`) is read from the block.
      const text = m[3] !== undefined ? m[3] : (block.match(/const message =\s*`([^`]*)`/) || [])[1] || '';
      if (!name || !(/^\$\{[^}]*(?:length|size|count)\b[^}]*\}/i.test(text) || /\w\(s\)/.test(text))) continue;
      if (/\bitems:/.test(m[2])) continue;
      out.add(name);
    }
  }
  return [...out].sort();
}

// Rows that stay on the category clock. This list only shrinks: a new row names its cases.
const KNOWN = [
  'Audience coverage: open-show gaps', // counts per source site, not per show
  'Commercial model: stored vs fresh run', // a model run, not cases
  'Data quality: missed opening-night broadcasts', // already waits out its own two-day window
  'Data: Tours To You pages not checked', // a queue: with cases, a reader always one day behind would never show
  'Data: early publish dates awaiting page-date recheck', // a queue over a limit, with its own two-day grace
  'Quality: closing dates being read', // a queue, as above
  'Quality: corpus drift', // names audits, each with its own card
  'Quality: standingCoverage drift', // an outlet list decision per market
  'SEO: health',
];

test('a row that counts cases names them, apart from the known ones', () => {
  const shown = uncased(SRC).filter((n) => plainHealthLine(n) !== n);
  assert.deepEqual(shown, KNOWN);
});

test('the detector sees a row without cases, and not one with them', () => {
  const src = (items) => `\n    runCheck('Quality: x', () => {\n      const name = 'Quality: x';\n      return {\n        name,\n        status: 'warn',\n${items}        message: \`\${a.length} review(s) (\${b ? \`\${c}\` : ''})\`,\n      };\n    }),`;
  assert.deepEqual(uncased(src('')), ['Quality: x']);
  assert.deepEqual(uncased(src('        items: a,\n')), []);
});

const ROW = 'Data quality: cross-outlet attribution drift';
const SCAN = 'no unreviewed T1/T2 fullText-present cross-outlet attribution suspects remain';
const GUARD = 'no live-scoring review-text file has a reverted wrongAttribution clear';
const tap = (...names) => `ok 1 - fine\n${names.map((n, i) => `not ok ${i + 2} - ${n}\n  ---\n  error: 'x'\n  ...`).join('\n')}\n# tests ${names.length + 1}\n# fail ${names.length}\n`;
const spec = (...names) => `\u2714 fine (1.2ms)\n${names.map((n) => `\u2716 ${n} (15295.3ms)`).join('\n')}\n\u2139 tests ${names.length + 1}\n\u2139 fail ${names.length}\n\n\u2716 failing tests:\n\n${names.map((n) => `\u2716 ${n} (15295.3ms)`).join('\n')}\n`;

test('the wrong-outlet check lists its cases, in both test reporters', () => {
  for (const out of [tap, spec]) {
    assert.deepEqual(casesOf({ output: out(SCAN), files: ['s/a.json'] }), ['s/a.json']);
    // A failure the scans do not explain is a case of its own, never hidden behind a fresh review.
    assert.deepEqual(casesOf({ output: out(SCAN, GUARD), files: ['s/a.json'] }), ['s/a.json', `assertion: ${GUARD}`]);
    assert.deepEqual(casesOf({ output: out(GUARD), files: [] }), [`assertion: ${GUARD}`]);
    // Not explained: the row keeps its old clock and shows.
    assert.equal(casesOf({ output: out(SCAN), files: [] }), null);
  }
  assert.equal(casesOf({ output: '# fail 1\n', files: ['s/a.json'] }), null);
  const now = Date.parse('2027-01-01T12:00:00Z');
  assert.deepEqual(dated('a', () => ({ textFetchedAt: '2027-01-01T10:10:17Z', firstSeenAt: '2026-08-04T00:00:00Z' }), now), { key: 'a', since: '2027-01-01T10:10:17Z' });
  // An old review doubted only today (its name was filled in, or a second credit arrived) must not bring its old date.
  assert.deepEqual(dated('a', () => ({ textFetchedAt: '2026-08-04T00:00:00Z' }), now), { key: 'a' });
  assert.deepEqual(dated('a', () => { throw new Error('gone'); }, now), { key: 'a' });
  assert.equal(driftItems({ cases: null }), undefined);
  assert.equal(driftItems({}), undefined);
});

test('the snapshot of a failed run carries its cases to the row', () => {
  const io = { suspects: () => ['s/a.json'], readReview: () => ({ textFetchedAt: new Date().toISOString() }) };
  const snap = buildSnapshot({ exitCode: 1, output: tap(SCAN) }, io);
  assert.equal(snap.passed, false);
  assert.deepEqual(driftItems(JSON.parse(JSON.stringify(snap))).map((c) => c.key), ['s/a.json']);
  assert.ok(snap.cases[0].since);
  // A clean run never lists, and a listing that breaks leaves the row on its old clock.
  assert.equal(driftItems(buildSnapshot({ exitCode: 0, output: '# tests 1\n# fail 0\n' }, { suspects: () => assert.fail('called') })), undefined);
  assert.equal(driftItems(buildSnapshot({ exitCode: 1, output: tap(SCAN) }, { suspects: () => { throw new Error('x'); } })), undefined);
});

test('a review that arrived today is held; one the repair fails on for two days shows with its own date', () => {
  const at = (h) => new Date(Date.parse('2027-01-01T10:23:00Z') + h * 3600000).toISOString();
  const row = (...files) => [{ name: ROW, status: 'warn', items: driftItems({ cases: files }) }];
  const before = { firstSeen: {}, cleared: { [ROW]: { at: at(-72), firstSeen: '2026-12-18T08:18:53.089Z', status: 'warn' } }, itemSeen: { [ROW]: { 'old/x.json': { first: '2026-12-29T10:13:57.000Z', last: '2026-12-29T10:13:57.000Z' } } } };
  const first = updateFirstSeen(before, row('the-ritz-2007/a.json'), at(0));
  assert.equal(first.firstSeen[ROW], at(0));
  assert.equal(isSettling({ name: ROW, firstSeen: first.firstSeen[ROW] }, 'warn', Date.parse(at(1))), true);
  // Another review the next day: a different case, still held.
  const second = updateFirstSeen(first, row('high-regional-2010/b.json'), at(24));
  assert.equal(second.firstSeen[ROW], at(24));
  // The same one 50 hours on: the repair failed, so it shows.
  const third = updateFirstSeen(second, row('high-regional-2010/b.json'), at(74));
  assert.equal(isSettling({ name: ROW, firstSeen: third.firstSeen[ROW] }, 'warn', Date.parse(at(74))), false);
});

test('an undone approval and a missing show name their cases', () => {
  const [r] = approvedFixDriftResults({ status: 0, output: JSON.stringify({ unexplainedCount: 1, scannedWithApprovedFixes: 9, unexplained: [{ file: 's/a.json', field: 'wrongProduction' }] }) });
  assert.deepEqual(r.items, ['s/a.json|wrongProduction']);
  const ranked = rankReverseDiscoveryBacklog({ candidates: [{ title: 'Middlemarch', source: 'guardian-review' }], state: {}, nowMs: 0 });
  assert.equal(ranked.keys.length, 1);
  assert.equal(typeof ranked.keys[0], 'string');
});
