// BRO-9605 class guard: an owner-judgment card must carry a DECISION NEEDED question.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { ownerJudgmentParkRefused } = require('./owner-judgment-park.js');

test('marker with no question is refused for a session filer', () => {
  assert.equal(ownerJudgmentParkRefused({ park: 'owner call', notes: 'Pick a vendor.\n\nVERIFY: owner-judgment', env: {} }), true);
});
test('marker with a DECISION NEEDED question is allowed', () => {
  assert.equal(ownerJudgmentParkRefused({ park: 'owner call', notes: 'DECISION NEEDED: Run paid ads at launch, yes or no?\n\nVERIFY: owner-judgment', env: {} }), false);
});
test('a card with no marker is untouched', () => {
  assert.equal(ownerJudgmentParkRefused({ park: 'owner call', notes: 'plain card', env: {} }), false);
});
test('cron filers (explicit source or workflow) keep their own paths', () => {
  assert.equal(ownerJudgmentParkRefused({ park: 'owner call', notes: 'VERIFY: owner-judgment', source: 'workflow:x', env: {} }), false);
  assert.equal(ownerJudgmentParkRefused({ park: 'owner call', notes: 'VERIFY: owner-judgment', env: { GITHUB_WORKFLOW: 'w' } }), false);
});
test('self/dispatch cards, quoted markers and cards with a safe command are not refused', () => {
  assert.equal(ownerJudgmentParkRefused({ notes: 'x\n\nVERIFY: owner-judgment', env: {} }), false);
  assert.equal(ownerJudgmentParkRefused({ park: 'p', notes: 'Cards with `VERIFY: owner-judgment` are skipped.', env: {} }), false);
  assert.equal(ownerJudgmentParkRefused({ park: 'p', notes: 'VERIFY: owner-judgment\nVERIFY: node scripts/recurrence-detector.js --check-class x --quiet', env: {} }), false);
  assert.equal(ownerJudgmentParkRefused({ park: 'p', notes: 'VERIFY (correction): owner-judgment', source: 'session', env: {} }), true);
});
test('quoted markers (blockquote, fenced block) are not refused; a real marker after a fence is', () => {
  assert.equal(ownerJudgmentParkRefused({ park: 'p', notes: '> VERIFY: owner-judgment', env: {} }), false);
  assert.equal(ownerJudgmentParkRefused({ park: 'p', notes: '```\nVERIFY: owner-judgment\n```', env: {} }), false);
  assert.equal(ownerJudgmentParkRefused({ park: 'p', notes: '```\nx\n```\nVERIFY: owner-judgment', env: {} }), true);
});
test('linear-brain create is wired to the refusal', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'linear-brain.js'), 'utf8');
  assert.match(src, /ownerJudgmentParkRefused/);
});
