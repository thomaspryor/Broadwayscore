// BRO-7622: a RECHECK-AFTER report must show which command the nightly recheck will run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { previewRecheckCommand, namesCommand } = require('./recheck-report-preview.js');

// BRO-6794 as it was on 2026-11-02 (trimmed): description arms nothing usable,
// the launch snapshot is the broken market-name command, and the report names the
// real probe mid-sentence.
const BAD = 'node scripts/lib/verify-data-backfill.js --show=broadway,west-end,regional,tour --reviews=1835';
const GOOD = 'node scripts/check-never-audited-backlog.js --max=100';
const issue = {
  identifier: 'BRO-6794', title: 'Older-years sweep remainder', state: { name: 'In Progress', type: 'started' },
  description: `Remainder of BRO-6761.\n\n## Acceptance criteria\n\n\`${BAD}\`\n`,
  comments: { nodes: [{ body: 'Claimed by local session', createdAt: '2026-11-02T13:45:25Z' }] },
};
const launchEntries = [{ ts: '2026-11-02T13:45:05Z', event: 'launch', linearId: 'BRO-6794', notionId: null, verifyCmd: BAD }];

test('BRO-6794 replay: mid-sentence VERIFY is shadowed by the dispatch snapshot -> warn', () => {
  const reportBody = `**Session report (paused)**\n\nLanded the probe. RECHECK-AFTER: 2026-11-16 VERIFY: ${GOOD}. Not started: blocked hosts.`;
  const r = previewRecheckCommand({ issue, reportBody, launchEntries, now: '2026-11-02T14:19:54Z' });
  assert.equal(r.warn, true);
  assert.equal(r.cmd, BAD);
});

test('a correction line on its own makes the recheck run the real probe -> no warning', () => {
  const reportBody = `**Session report (paused)**\n\nRECHECK-AFTER: 2026-11-16\n\nVERIFY (correction): ${GOOD}\n`;
  const r = previewRecheckCommand({ issue, reportBody, launchEntries, now: '2026-11-02T14:19:54Z' });
  assert.equal(r.warn, false);
  assert.equal(r.cmd, GOOD);
});

test('stamp with no runnable command anywhere -> warn with no command', () => {
  const bare = { ...issue, description: 'prose only' };
  const r = previewRecheckCommand({ issue: bare, reportBody: 'RECHECK-AFTER 2026-11-16 (colon-less stamp)', launchEntries: [], now: '2026-11-02T14:19:54Z' });
  assert.equal(r.warn, true);
  assert.equal(r.cmd, null);
});

test('no stamp -> null (nothing to preview)', () => {
  assert.equal(previewRecheckCommand({ issue, reportBody: 'done, VERIFY: x', launchEntries }), null);
});

// Ship-check findings (BRO-7622): no false warning on NO-VERIFY or spacing; no missed one on a prefix.
test('NO-VERIFY: lines and whitespace differences do not warn', () => {
  const armed = { ...issue, description: `## Acceptance criteria\n\n\`${GOOD}\`\n` };
  const noVerify = previewRecheckCommand({ issue: armed, reportBody: 'RECHECK-AFTER: 2026-11-16\nNO-VERIFY: A/B was fine', launchEntries: [], now: '2026-11-02T14:19:54Z' });
  assert.equal(noVerify.warn, false);
  const spaced = previewRecheckCommand({ issue: armed, reportBody: 'RECHECK-AFTER: 2026-11-16 VERIFY: `node  scripts/check-never-audited-backlog.js --max=100`', launchEntries: [], now: '2026-11-02T14:19:54Z' });
  assert.equal(spaced.warn, false);
});
test('namesCommand matches whole commands only', () => {
  assert.equal(namesCommand('VERIFY: node x.js --max=100.', 'node x.js --max=100'), true);
  assert.equal(namesCommand('VERIFY: node x.js --max=100', 'node x.js --max=10'), false);
});

test('BRO-7994: the One Tap recheck (test -f) warns that it passes whatever happens live', () => {
  const oneTap = { ...issue, identifier: 'BRO-6917', description: 'prose only' };
  const reportBody = '**Session report (paused)**\n\nRECHECK-AFTER: 2026-12-21\n\nVERIFY: test -f src/lib/google-one-tap.ts\n';
  const r = previewRecheckCommand({ issue: oneTap, reportBody, launchEntries: [], now: '2026-11-21T12:00:00Z' });
  assert.equal(r.warn, true);
  assert.equal(r.cmd, 'test -f src/lib/google-one-tap.ts');
  assert.match(r.message, /only shows a file exists/);
});

// BRO-8426: BRO-7437 was stamped RECHECK-AFTER 2026-11-28 for a 21-quiet-day
// check whose last case was 11-23, so it could not pass before 12-14.
test('a stamp before the check can possibly pass -> warn with the earliest date', () => {
  const CMD = 'node scripts/recurrence-detector.js --check-class shows-missing-poster-synopsis-tickets --quiet';
  const card = { ...issue, identifier: 'BRO-7437', description: `## Acceptance criteria\n\nVERIFY: ${CMD}\n` };
  const reportBody = `**Session report (paused)**\n\nRECHECK-AFTER: 2026-11-28\n\nVERIFY: ${CMD}\n`;
  const earliestPass = () => ({ atMs: Date.parse('2026-12-14T12:41:17Z'), why: 'last case 2026-11-23, needs 21 quiet days' });
  const r = previewRecheckCommand({ issue: card, reportBody, launchEntries: [], now: '2026-11-24T10:58:18Z', earliestPass });
  assert.equal(r.warn, true);
  assert.equal(r.cmd, CMD);
  assert.match(r.message, /before this check can pass/);
  assert.match(r.message, /RECHECK-AFTER: 2026-12-15/);
  const late = previewRecheckCommand({ issue: card, reportBody: reportBody.replace('2026-11-28', '2026-12-15'), launchEntries: [], now: '2026-11-24T10:58:18Z', earliestPass });
  assert.equal(late.warn, false, 'a stamp after the window is fine');
  const never = previewRecheckCommand({ issue: card, reportBody, launchEntries: [], now: '2026-11-24T10:58:18Z', earliestPass: () => ({ atMs: null, never: true, why: 'needs an explicit resolve' }) });
  assert.match(never.message, /Waiting cannot make it pass/);
  const unknown = previewRecheckCommand({ issue: card, reportBody, launchEntries: [], now: '2026-11-24T10:58:18Z', earliestPass: () => ({ atMs: null, why: 'cadence is unknown' }) });
  assert.equal(unknown.warn, true);
  assert.doesNotMatch(unknown.message, /Waiting cannot make it pass/);
});

test('BRO-8797: the preview names the level and how to write it', () => {
  const plain = { identifier: 'BRO-1', title: 'Fix', state: { name: 'In Progress', type: 'started' }, description: '', comments: { nodes: [] } };
  const cmd = 'node --test scripts/lib/recheck-level.test.mjs';
  const guessed = previewRecheckCommand({ issue: plain, reportBody: `Fixed on main.\nRECHECK-AFTER: 2099-01-01\n\nVERIFY: ${cmd}` });
  assert.match(guessed.message, /Level read from the words: L1/);
  assert.match(guessed.message, /only a written L1 closes before its date/);
  const written = previewRecheckCommand({ issue: plain, reportBody: `Fixed on main.\nRECHECK-AFTER: 2099-01-01 LEVEL: L1\n\nVERIFY: ${cmd}` });
  assert.match(written.message, /Level written on the stamp: L1\. It may close before its date/);
  const l2 = previewRecheckCommand({ issue: plain, reportBody: `Confirm in the nightly ledger.\nRECHECK-AFTER: 2099-01-01 LEVEL: L1\n\nVERIFY: ${cmd}` });
  assert.doesNotMatch(l2.message, /may close before its date/);
});

test('BRO-8803: an L2 stamp naming no workflow is told to name one', () => {
  const plain = { identifier: 'BRO-1', title: 'Fix', state: { name: 'In Progress', type: 'started' }, description: '', comments: { nodes: [] } };
  const cmd = 'node --test scripts/lib/recheck-level.test.mjs';
  const bare = previewRecheckCommand({ issue: plain, reportBody: `Fixed; the nightly run picks it up.\nRECHECK-AFTER: 2099-01-01 LEVEL: L2\n\nVERIFY: ${cmd}` });
  assert.match(bare.message, /name it next to the stamp/);
  const named = previewRecheckCommand({ issue: plain, reportBody: `Fixed; data-health-check.yml picks it up.\nRECHECK-AFTER: 2099-01-01 LEVEL: L2\n\nVERIFY: ${cmd}` });
  assert.doesNotMatch(named.message, /name it next to the stamp/);
  // A job-output check closes on its own once the fix is 48h old: no false warning.
  const job = previewRecheckCommand({ issue: plain, reportBody: `Fixed.\nRECHECK-AFTER: 2099-01-01 LEVEL: L2\n\nVERIFY: node scripts/check-health-row-absent.js --row-b64 eA` });
  if (job) assert.doesNotMatch(job.message, /name it next to the stamp/);
});
