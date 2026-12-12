// BRO-8995: the giant dated-card batch. Reads the batch ledger and asserts every close
// rests on a passing real test and no owner-question or money card was touched.
// LIVE-DATA-LANE: reads data/audit/board-giant-batch-dated-2026-12.jsonl, the ledger this one-off batch writes; no bot writes it, but it is repo data, so it runs in the corpus-drift lane.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const rules = require(path.join(ROOT, 'scripts/lib/giant-batch-dated.js'));
const { isStrongAutoCloseCommand } = require(path.join(ROOT, 'scripts/lib/autonomous-recheck-core.js'));
const LEDGER = path.join(ROOT, rules.LEDGER_REL);
const rows = fs.existsSync(LEDGER) ? fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];

test('the batch ledger exists and has rows', () => {
  assert.ok(rows.length > 0, `${rules.LEDGER_REL} has no rows`);
  for (const r of rows) for (const k of ['id', 'action', 'command', 'result']) assert.ok(k in r, `${r.id} row lacks ${k}`);
});

test('every close has a passing real test as its evidence', () => {
  const closes = rows.filter((r) => r.action === 'close');
  for (const r of closes) {
    assert.equal(r.result, 'pass', `${r.id} closed without a pass`);
    assert.ok(isStrongAutoCloseCommand(r.command), `${r.id} closed on a generic command: ${r.command}`);
    assert.ok(!/retry/i.test(r.detail || ''), `${r.id} closed on a flake-retry pass`);
    if (r.applied) assert.equal(r.ok, true, `${r.id} is labeled close but the close was refused`);
  }
  // A refused write is labeled <action>-refused, so the board count matches the ledger.
  for (const r of rows.filter((x) => x.ok === false)) assert.match(r.action, /-refused$/, `${r.id} refused but labeled ${r.action}`);
  // Owner correction 2026-12-08: no other kind of close exists.
  for (const r of rows) assert.ok(['close', 'keep', 'handback', 'skip', 'close-refused', 'keep-refused', 'handback-refused', 'reopen'].includes(r.action), `${r.id} has action ${r.action}`);
});

test('no owner-question, money or sibling card was touched', () => {
  for (const r of rows.filter((x) => x.action !== 'skip')) {
    assert.equal(r.excluded, null, `${r.id} was excluded yet acted on`);
    assert.ok(!rules.MONEY_RE.test(r.title || ''), `${r.id} is a money/accounts/email/post card: ${r.title}`);
    assert.ok(!rules.NEVER_TOUCH.includes(r.id), `${r.id} belongs to another batch`);
  }
  for (const r of rows.filter((x) => x.action === 'skip')) assert.ok(r.excluded, `${r.id} skipped with no reason`);
});

test('decide: only a passing strong check closes', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  const strong = 'node --test tests/unit/x.test.mjs';
  assert.equal(rules.decide({ cmd: strong, strong: true, result: { status: 'pass' } }).action, 'close');
  assert.equal(rules.decide({ cmd: strong, strong: true, result: { status: 'pass', detail: 'passed on retry (first run flaked)' } }).action, 'keep');
  assert.equal(rules.decide({ cmd: 'npx tsc --noEmit', strong: false, result: { status: 'pass' } }).action, 'keep');
  assert.equal(rules.decide({ cmd: strong, strong: true, prepassed: true, result: { status: 'pass' } }).action, 'keep');
  assert.equal(rules.decide({ cmd: strong, strong: true, commentedAfterStamp: true, result: { status: 'pass' } }).action, 'keep');
  assert.equal(rules.decide({ cmd: strong, strong: true, result: { status: 'unverifiable', detail: 'exit 3' } }).action, 'keep');
  assert.equal(rules.decide({ cmd: strong, strong: true, result: { status: 'fail', detail: 'assert' } }).action, 'handback');
  assert.equal(rules.decide({ cmd: null, strong: false, result: null }).action, 'keep');
  // A quiet window nearly over still does not close (owner correction).
  const rc = 'node scripts/recurrence-detector.js --check-class x --quiet';
  const stamp = now - 10 * 86400000; // fix stamped 10 days ago
  assert.equal(rules.decide({ cmd: rc, strong: true, result: { status: 'fail', detail: 'FAIL: last case 20d ago, needs 21' }, stampAtMs: stamp, nowMs: now }).action, 'keep');
  // A case after the fix's stamp is a real failure.
  assert.equal(rules.decide({ cmd: rc, strong: true, result: { status: 'fail', detail: 'FAIL: last case 2d ago, needs 21' }, stampAtMs: stamp, nowMs: now }).action, 'handback');
  const al = 'node scripts/check-alert-condition-absent.js --key-b64 eA';
  const fired = (h) => ({ status: 'fail', detail: `FAIL: "k" still firing — open, last fired 2026-12-08T06:00:00Z (${h}h ago, within 168h)` });
  assert.equal(rules.decide({ cmd: al, strong: true, result: fired(6), stampAtMs: now - 3 * 3600000, nowMs: now }).action, 'keep');
  assert.equal(rules.decide({ cmd: al, strong: true, result: fired(1), stampAtMs: now - 3 * 3600000, nowMs: now }).action, 'handback');
  // Alert hours get no day of slack even when the hours divide to a whole day.
  assert.equal(rules.parseStreak('last fired 2026-12-01T00:00:00Z (24h ago, within 168h)').unit, 'hours');
  assert.equal(rules.decide({ cmd: al, strong: true, result: fired(24), stampAtMs: now - 30 * 3600000, nowMs: now }).action, 'handback');
});

test('exclusionReason: owner and money cards are skipped', () => {
  const base = { id: 'BRO-1', stateType: 'backlog', name: 'Fix scraper', notes: '', comments: [], traits: [] };
  assert.equal(rules.exclusionReason(base), null);
  assert.ok(rules.exclusionReason({ ...base, name: 'Cut Bright Data spend' }));
  assert.ok(rules.exclusionReason({ ...base, name: 'Opening-night email draft' }));
  assert.ok(rules.exclusionReason({ ...base, notes: 'DECISION NEEDED: x' }));
  assert.ok(rules.exclusionReason({ ...base, comments: ['DECISION NEEDED: y'] }));
  assert.ok(rules.exclusionReason({ ...base, traits: ['parked-real-block'] }));
  assert.ok(rules.exclusionReason({ ...base, id: 'BRO-8774' }));
  assert.ok(rules.exclusionReason({ ...base, stateType: 'started', status: 'In Review' }));
});

test('a batch "left it open" note does not block the nightly auto-close later', () => {
  const core = require(path.join(ROOT, 'scripts/lib/autonomous-recheck-core.js'));
  const note = rules.buildKeepComment({ cmd: 'node --test a.test.mjs', sha: 'abc', detail: 'x', why: 'needs time' });
  assert.ok(core.commentsAfterStampBlockClose([note]) === false, 'the batch note blocks the nightly auto-close');
  assert.ok(core.commentsAfterStampBlockClose(['A person wrote this']) === true);
});
