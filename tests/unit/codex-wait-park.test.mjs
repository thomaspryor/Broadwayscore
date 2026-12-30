// BRO-8215: a Codex partial landing whose open items are only a dated wait goes to Paused with the
// stamp, not Todo (where BRO-8215 sat re-claimable with nothing to do until 2026-12-20).
// Requires the real helpers (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const r = require('../../scripts/lib/codex-runner.js');
const { parseRecheckAfter } = require('../../scripts/lib/recheck-stamp.js');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const NOW = Date.parse('2026-11-29T18:00:00Z');
// Verbatim from the runner's BRO-8215 note (2026-11-29).
const BRO_8215 = 'RECHECK-AFTER 2026-12-20 (21 days after this land); run `node scripts/recurrence-detector.js --check-class text-missed-at-first-pass-off-west-end-thestage --quiet` and confirm it passes with no new thestage first-pass misses.';

test('BRO-8215: the real wait-only item is a wait until 2026-12-20', () => {
  assert.deepEqual(r.waitOnlyRemaining([BRO_8215], NOW), { recheckAfter: '2026-12-20', verify: 'node scripts/recurrence-detector.js --check-class text-missed-at-first-pass-off-west-end-thestage --quiet', quietOnly: true });
});

test('a past date is not a wait: the card still goes to Todo', () => {
  assert.equal(r.waitOnlyRemaining([BRO_8215], Date.parse('2026-12-21T00:00:00Z')), null);
});

test('a real work item next to a wait keeps the card in Todo', () => {
  assert.equal(r.waitOnlyRemaining([BRO_8215, 'Backfill the three shows by hand.'], NOW), null);
  assert.equal(r.waitOnlyRemaining(['Fix the extractor; RECHECK-AFTER 2026-12-20 then confirm.'], NOW), null);
});

test('no items is not a wait', () => {
  assert.equal(r.waitOnlyRemaining([], NOW), null);
  assert.equal(r.waitOnlyRemaining(undefined, NOW), null);
});

test('several waits: the latest date wins (the check cannot pass before it)', () => {
  const out = r.waitOnlyRemaining(['RECHECK-AFTER: 2026-12-05 run the check.', 'Not before 2026-12-20, re-run the recurrence check.'], NOW);
  assert.deepEqual(out, { recheckAfter: '2026-12-20', verify: null, quietOnly: false });
});

test('the pause note puts the canonical stamp before any other date', () => {
  const body = 'Codex report mentions RECHECK-AFTER 2026-12-01 in passing.';
  const note = r.waitParkBody({ recheckAfter: '2026-12-20', verify: r.waitOnlyRemaining([BRO_8215], NOW).verify, remaining: [BRO_8215], body });
  assert.equal(parseRecheckAfter(note), Date.parse('2026-12-20T00:00:00Z'));
  const { extractVerifyCmd } = require('../../scripts/lib/autonomous-verify-cmd.js');
  const { isSafeCheckCommand } = require('../../scripts/lib/autonomous-triage-core.js');
  assert.equal(extractVerifyCmd(note, isSafeCheckCommand).cmd, 'node scripts/recurrence-detector.js --check-class text-missed-at-first-pass-off-west-end-thestage --quiet', 'the recheck finds a runnable check in the note');
  assert.ok(!note.includes(r.BOUNCED_MARKER), 'not a bounce: the 14-day bounce hide must not apply');
});

test('class guard: settleLanded checks for a wait-only landing before its Todo move', () => {
  const src = readFileSync(join(ROOT, 'scripts/codex/daily-runner.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function settleLanded('));
  const body = fn.slice(0, fn.indexOf('\nasync function ', 10));
  const wait = body.indexOf('R.waitOnlyRemaining(');
  assert.doesNotMatch(body, /partial && !OPTS\.dryRun \? R\.waitOnlyRemaining/, 'a dry run reports the real destination (moveCard handles dry run)');
  const todo = body.indexOf("moveCard(id, 'Todo', `${R.BOUNCED_MARKER}\\n${R.PARTIAL_HEADING}");
  assert.ok(wait > 0, 'settleLanded must call R.waitOnlyRemaining');
  assert.ok(todo > wait, 'the wait check must come before the partial Todo move');
  assert.match(body, /moveCard\(id, 'Paused', note\)/);
});
