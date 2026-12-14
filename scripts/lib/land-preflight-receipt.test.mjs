import test from 'node:test';
import assert from 'node:assert/strict';
import { receiptMissingWarning } from './land-preflight.mjs';

const allow = { decision: 'allow', reason: 'ship-check coverage complete', gatedLines: 200 };
const R = 'Review-Receipt: v1 ' + 'a'.repeat(64) + ' toolu_1';

test('reviewed but no receipt on the pushed commits warns', () => {
  assert.match(receiptMissingWarning({ cov: allow, seams: { messages: ['squashed commit', ''] } }), /no pushed commit carries its Review-Receipt/);
});

test('silent with a receipt, a small diff, a block, a bypass, or no verdict', () => {
  assert.equal(receiptMissingWarning({ cov: allow, seams: { messages: ['fix on top', `first\n\n${R}`] } }), null);
  assert.equal(receiptMissingWarning({ cov: { ...allow, gatedLines: 10 }, seams: { messages: ['x'] } }), null);
  assert.equal(receiptMissingWarning({ cov: { decision: 'block', reason: 'review coverage incomplete' }, seams: { messages: ['x'] } }), null);
  assert.equal(receiptMissingWarning({ cov: { decision: 'allow', reason: 'NO-SHIP-CHECK bypass: api down', gatedLines: 200 }, seams: { messages: ['x'] } }), null);
  assert.equal(receiptMissingWarning({ cov: null }), null);
});

test('a commit made earlier in the same command, or an unreadable range, is not judged', () => {
  assert.equal(receiptMissingWarning({ cov: { ...allow, pending: true }, seams: { messages: ['x'] } }), null);
  assert.equal(receiptMissingWarning({ cov: allow, root: process.cwd(), base: 'no-such-ref-bro9330', src: 'HEAD' }), null);
});

test('real repo: the reviewed and stamped step 1 land commit has its receipt', async () => {
  const { execFileSync } = await import('node:child_process');
  let sha = null;
  try { sha = execFileSync('git', ['log', '--all', '--format=%H', '--grep=Review-Receipt: v1', '-1'], { encoding: 'utf8' }).trim(); } catch { /* shallow */ }
  if (!sha) return;
  assert.equal(receiptMissingWarning({ cov: allow, root: process.cwd(), base: `${sha}~1`, src: sha }), null);
});
