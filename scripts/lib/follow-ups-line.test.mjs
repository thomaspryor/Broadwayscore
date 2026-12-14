import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { evaluateFollowUps, lastFollowUpsLine, BLOCK_FROM } = require('./follow-ups-line.js');

const before = { now: new Date('2026-12-15T00:00:00Z'), env: {} };
const after = { now: new Date(Date.parse(BLOCK_FROM) + 1000), env: {} };

test('missing line warns before the block date and blocks after it', () => {
  const r1 = evaluateFollowUps({ commentText: 'Outcome: done' }, before);
  assert.equal(r1.ok, false); assert.equal(r1.block, false); assert.match(r1.message, /advisory until/);
  const r2 = evaluateFollowUps({ commentText: 'Outcome: done' }, after);
  assert.equal(r2.ok, false); assert.equal(r2.block, true); assert.match(r2.message, /no FOLLOW-UPS line/);
});

test('none, none with a reason, and card ids pass', () => {
  for (const line of ['FOLLOW-UPS: none', 'FOLLOW-UPS: none, the visual gate push detector is already BRO-9400', 'FOLLOW-UPS: BRO-123, BRO-456', '- **FOLLOW-UPS:** BRO-9', '**FOLLOW-UPS:** none', '**FOLLOW-UPS**: none', '__FOLLOW-UPS__: BRO-7', 'FOLLOWUPS: nothing left', 'FOLLOW-UPS: None.']) {
    assert.equal(evaluateFollowUps({ commentText: `Outcome\n${line}\nPR-EVIDENCE: x` }, after).ok, true, line);
  }
});

test('leftovers named without a card do not pass', () => {
  const r = evaluateFollowUps({ commentText: 'FOLLOW-UPS: do the same for the West End pages' }, after);
  assert.equal(r.ok, false); assert.match(r.message, /no card/);
  assert.equal(evaluateFollowUps({ commentText: 'FOLLOW-UPS:' }, after).ok, false);
  // a bare line never borrows the next line's card id
  assert.equal(evaluateFollowUps({ commentText: 'FOLLOW-UPS:\nPR-EVIDENCE: merged (BRO-123)' }, after).ok, false);
  // tokens shaped like card ids are not cards
  assert.equal(evaluateFollowUps({ commentText: 'FOLLOW-UPS: UTF-8 handling, ISO-8601 dates' }, after).ok, false);
  assert.equal(evaluateFollowUps({ commentText: 'FOLLOW-UPS: none yet, do the same for X' }, after).ok, false);
});

test('prose and quoted templates do not count', () => {
  // lower-case prose is not the line, so the earlier real line stands
  assert.equal(evaluateFollowUps({ existingComments: ['FOLLOW-UPS: BRO-9'], commentText: 'follow-up: tweak copy' }, after).ok, true);
  assert.equal(evaluateFollowUps({ commentText: 'Template:\n```\nFOLLOW-UPS: none\n```' }, after).ok, false);
  // the description (the plan) is not read
  assert.equal(evaluateFollowUps({ description: 'FOLLOW-UPS: none' }, after).ok, false);
});

test('automated closers carry a passing line', async () => {
  const { AUTOMATED_CLOSE_LINE } = require('./follow-ups-line.js');
  assert.equal(evaluateFollowUps({ commentText: 'Closed by sweep.' + AUTOMATED_CLOSE_LINE }, after).ok, true);
  const fs = await import('node:fs');
  for (const f of ['../close-stuck-verified-cards.js', '../sweep-recovered-alert-cards.js', './plan-refusal-escalation.js', './recheck-autoclose.js']) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    for (const line of src.split('\n').filter((l) => /'--state', 'Done', '--comment'/.test(l))) assert.match(line, /AUTO_FU/, `${f}: ${line.trim()}`);
  }
});

test('a line in a past comment or the description counts; this call wins', () => {
  assert.equal(evaluateFollowUps({ existingComments: ['FOLLOW-UPS: BRO-1'] }, after).ok, true);
  assert.equal(lastFollowUpsLine({ existingComments: ['FOLLOW-UPS: none'], commentText: 'FOLLOW-UPS: fix X later' }), 'fix X later');
  assert.equal(evaluateFollowUps({ existingComments: ['FOLLOW-UPS: none'], commentText: 'FOLLOW-UPS: fix X later' }, after).ok, false);
});

test('kill switch', () => {
  assert.equal(evaluateFollowUps({}, { now: after.now, env: { FOLLOW_UPS_GATE_DISABLED: '1' } }).ok, true);
});

test('the Done gate in linear-brain.js calls it', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../linear-brain.js', import.meta.url), 'utf8');
  assert.match(src, /require\('\.\/lib\/follow-ups-line\.js'\)\.evaluateFollowUps/);
  const ses = fs.readFileSync(new URL('../linear-session.js', import.meta.url), 'utf8');
  assert.match(ses, /require\('\.\/lib\/follow-ups-line\.js'\)\.evaluateFollowUps/);
});
