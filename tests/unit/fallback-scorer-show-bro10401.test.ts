/**
 * The single-model fallback must know which show it scores, and must not turn a
 * verdict on another show into this show's score (BRO-10401).
 * Fixture text is synthetic, not a real review (the repo is public).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ReviewScorer } from '../../scripts/llm-scoring/scorer';
import { buildPrompt } from '../../scripts/llm-scoring/config';

const require = createRequire(import.meta.url);
const { NO_JUDGMENT_OF_SHOW, settleNoOpinionOfShow } = require('../../scripts/lib/no-opinion-of-show.js');
const { clearFailureFlags } = require('../../scripts/lib/clear-failure-flags.js');
const { isBlockedFromRescore } = require('../../scripts/lib/rescore-lifecycle.js');

const BODY = 'The headline production is a triumph, played with rare control by a company at the top of its form. '.repeat(12)
  + 'Across town, Sample Lantern is a rougher evening whose jokes arrive late. '.repeat(3);

function scorerAnswering(answer: Record<string, unknown>) {
  const calls: string[] = [];
  const scorer = new ReviewScorer('test-key', { maxRetries: 3 });
  (scorer as any).client = { messages: { create: async (req: any) => {
    calls.push(req.messages[0].content);
    return { usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: JSON.stringify(answer) }] };
  } } };
  return { scorer, calls };
}
const file = { showId: 'sample-lantern-2026', showTitle: 'Sample Lantern', outletId: 'x', fullText: BODY, contentTier: 'complete' } as any;

test('scoreReviewFile tells the model which show to score', async () => {
  const { scorer, calls } = scorerAnswering({ score: 45, judgesShow: true });
  const r = await scorer.scoreReviewFile(file);
  assert.equal(r.scoredFile?.assignedScore, 45);
  assert.match(calls[0], /## Show Being Scored\n"Sample Lantern"/);
});

test('a text that never judges the show gives no score, and is not asked again', async () => {
  const { scorer, calls } = scorerAnswering({ score: 92, judgesShow: false });
  const r = await scorer.scoreReviewFile(file);
  assert.equal(r.success, false);
  assert.equal(r.error, NO_JUDGMENT_OF_SHOW);
  assert.equal(calls.length, 1);
});

test('without a title the prompt has no leftover placeholder', () => {
  assert.doesNotMatch(buildPrompt(BODY), /\{context\}|Show Being Scored/);
});

test('when the clean-up cut the body, the whole stored body is read before giving up', async () => {
  const cut = `${'Sample Lantern opens the season, says the caption. ' + BODY}\n\nRecommended for you: Tickets from £20 at the box office.\n\n${'Its second act wanders and the jokes arrive late. '.repeat(8)}`;
  const { scorer, calls } = scorerAnswering({ score: 45, judgesShow: false });
  await scorer.scoreReviewFile({ ...file, fullText: cut });
  assert.equal(calls.length, 2);
  assert.ok(!calls[0].includes('second act wanders') && calls[1].includes('second act wanders'));
});

test('another show\'s stored score comes off, and the file is not asked again on the same text', () => {
  const data: any = { fullText: BODY, assignedScore: 92, llmScore: { score: 92 }, scoreSource: 'manual-cleared-haiku-fallback', needsRescore: true };
  settleNoOpinionOfShow(data, '2026-12-31T00:00:00.000Z');
  data.manualClearFallbackFailedAt = '2026-12-31T00:00:00.000Z';
  clearFailureFlags(data);
  assert.equal(data.assignedScore, null);
  assert.equal(data.llmScore, null);
  assert.ok(!data.needsRescore);
  assert.ok(data.manualClearFallbackFailedAt, 'the failure record survives the save');
  assert.equal(isBlockedFromRescore(data), true);
});

test('a score a person typed stays', () => {
  const data: any = { fullText: BODY, assignedScore: 64, humanReviewScore: 64, scoreSource: 'human-review' };
  assert.equal(settleNoOpinionOfShow(data).assignedScore, 64);
});
