// BRO-10148: a short answer to a stop hook must not cost the report its close lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('../../scripts/lib/codex-runner.js');

const PROMPT = 'user\nEnd with:\nROOT-CAUSE: <why the defect was possible>\nNO-ROOT-CAUSE: quoted from the prompt\n';
const FULL = [
  'codex', 'Fixed it.', '', 'ROOT-CAUSE: the final message replaced the report', '',
  'CLASS-GUARD: tests/unit/x.test.mjs', '', 'RED-THEN-GREEN: failed on main, passes now', '',
  'COUSINS: grepped scripts/, none', '', 'EFFECT: 4 of 16 refused before, 0 after', 'INBOX-RESOLUTION: fixed the parser',
  'REMAINING: rerun on the Mac', 'diff --git a/x b/x', '+ROOT-CAUSE: not a message', 'hook: Stop', 'codex', 'Nothing is still running.',
].join('\n');
const HOOK_ANSWER = 'Nothing is still running.';

test('a report cut to the hook answer gets its lines back', () => {
  const out = R.recoverCloseLines(HOOK_ANSWER, `${PROMPT}${FULL}`);
  assert.ok(out.startsWith(HOOK_ANSWER));
  for (const name of ['ROOT-CAUSE: the final', 'CLASS-GUARD:', 'RED-THEN-GREEN:', 'COUSINS:', 'EFFECT:', 'INBOX-RESOLUTION:']) assert.match(out, new RegExp(`^${name}`, 'm'));
  assert.doesNotMatch(out, /REMAINING|not a message|<why/);
});

test('a prompt that quotes the template does not count, nor does a placeholder', () => {
  assert.equal(R.recoverCloseLines(HOOK_ANSWER, PROMPT), HOOK_ANSWER);
  assert.equal(R.recoverCloseLines(HOOK_ANSWER, 'codex\nROOT-CAUSE: <why>\n'), HOOK_ANSWER);
});

test('a field the final message already has is not overridden by an older one', () => {
  const out = R.recoverCloseLines('EFFECT: measured 0 of 16', 'codex\nROOT-CAUSE: real\nEFFECT: not yet measured\n');
  assert.match(out, /^ROOT-CAUSE: real$/m);
  assert.doesNotMatch(out, /not yet measured/);
});

test('a partial final answer still gets the other fields, never a second root-cause answer', () => {
  const out = R.recoverCloseLines('NO-ROOT-CAUSE: only answered the hook', FULL);
  assert.match(out, /^COUSINS:/m);
  assert.doesNotMatch(out, /^ROOT-CAUSE:/m);
});

test('the partial final message being the last transcript block does not stop the search', () => {
  const partial = 'ROOT-CAUSE: newest answer';
  const out = R.recoverCloseLines(partial, `${FULL}\ncodex\n${partial}\n`);
  assert.match(out, /^COUSINS:/m);
  assert.equal(out.match(/^ROOT-CAUSE:/gm).length, 1);
});

test('a later root-cause-only message does not hide an older complete set', () => {
  const out = R.recoverCloseLines(HOOK_ANSWER, `${FULL}\ncodex\nROOT-CAUSE: newer answer\n`);
  assert.match(out, /^ROOT-CAUSE: newer answer$/m);
  assert.match(out, /^COUSINS:/m);
  assert.equal(out.match(/ROOT-CAUSE:/g).length, 1);
});

test('a truncated recovered section is still stripped', () => {
  const tailOnly = R.recoverCloseLines(HOOK_ANSWER, 'codex\nROOT-CAUSE: blocked, later date\n').slice(-60);
  assert.doesNotMatch(R.stripRecovered(`### head\n${tailOnly}`), /blocked|later date/);
});

test('recovered lines never steer the bounce class or parking, across fix rounds', () => {
  const recovered = R.recoverCloseLines(HOOK_ANSWER, 'codex\nROOT-CAUSE: the tests failed on the Mac until 2099-01-01\n');
  const both = `${recovered}\n\n--- after fixing the site build ---\nlater round\n\n${recovered}`;
  assert.doesNotMatch(R.stripRecovered(both), /ROOT-CAUSE|recovered/);
  assert.match(R.stripRecovered(both), /later round/);
  assert.equal(R.classifyBounce({ report: recovered }), R.classifyBounce({ report: HOOK_ANSWER }));
  assert.equal(R.blockedParkNote({ report: recovered }).recheckAfter, null);
});

test('runCodex applies the recovery only to a successful exec', () => {
  const src = fs.readFileSync(new URL('../../scripts/codex/daily-runner.js', import.meta.url), 'utf8');
  assert.match(src, /if \(r\.code === 0\) report = R\.recoverCloseLines\(report, r\.out\);/);
});
