// BRO-10200: a "not a review" label comes off only when a second set of models agrees.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyClearVote, createClearVoter, judgeClearVotes } = require('../../scripts/lib/nonreview-clear-vote.js');

const show = { id: 'miss-julie-off-broadway-2026', title: 'Miss Julie', openingDate: '2026-12-10' };
const record = { fullText: 'NextGen, a growing ensemble, has taken root.', url: 'https://theaterlife.com/interview-with-the-director/' };
const says = (...rounds) => { let n = 0; return { model: 'm', ask: async () => JSON.stringify({ verdict: rounds[n++] }) }; };
const down = { model: 'd', ask: async () => { throw new Error('503'); } };
const run = async (...voters) => (await createClearVoter({ voters })(show, record, [show])).outcome;

test('every answering model says review: confirmed', async () => {
  assert.equal(await run(says('review'), says('review')), 'confirmed');
  assert.equal(await run(says('review'), says('review'), down), 'confirmed');
});

test('no model says review: refused', async () => {
  assert.equal(await run(says('not_review'), says('not_review')), 'refused');
  assert.equal(await run(says('not_review'), says('other_production')), 'refused');
});

test('a split gets one more round, and must end unanimous', async () => {
  assert.equal(await run(says('review'), says('not_review', 'review')), 'unanswered', 'the first voter gave nothing readable in round two');
  assert.equal(await run(says('review', 'review'), says('not_review', 'review')), 'confirmed');
  assert.equal(await run(says('review', 'review'), says('not_review', 'not_review')), 'refused');
});

test('a "no" that drops out of the second round never turns into a yes', async () => {
  assert.equal(await run(says('review', 'review'), says('review', 'review'), says('not_review')), 'unanswered');
});

test('only a confirmed vote clears; a refusal is recorded, an outage leaves the row alone', () => {
  const at = (outcome) => { const safety = { safe: true, refusals: [] }; return [applyClearVote({ outcome, detail: 'x' }, safety), safety.safe, safety.refusals.map((r) => r.code)]; };
  assert.deepEqual(at('confirmed'), ['clear', true, []]);
  assert.deepEqual(at('refused'), ['keep', false, ['second-opinion']]);
  assert.deepEqual(at('unanswered'), ['leave-queued', true, []]);
});

test('fewer than two answers is an outage, never a verdict', async () => {
  assert.equal(await run(says('review'), down), 'unanswered');
  assert.equal(await run(says('not_review'), down), 'unanswered');
  assert.equal(await run(), 'unanswered');
  assert.equal(judgeClearVotes(null), 'unanswered');
});

test('both sweeps ask before clearing the label, and both workflows hold the voters\' keys', () => {
  for (const f of ['reverify-stale-cv-promoted.js', 'reverify-nulled-cv-promoted.js']) {
    const src = fs.readFileSync(new URL(`../../scripts/${f}`, import.meta.url), 'utf8');
    const ask = src.indexOf('await confirmClear(');
    assert.ok(ask > 0 && ask < src.indexOf('data.isNonReview = false'), f);
    assert.match(src.slice(ask), /applyClearVote\(vote, safety\)[\s\S]{0,400}?clean = step === 'clear';/, f);
  }
  for (const f of ['reverify-cv-promoted-weekly.yml', 'reverify-cv-promoted-nonreview.yml']) {
    const src = fs.readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), 'utf8');
    for (const k of ['ANTHROPIC', 'OPENAI', 'GEMINI']) assert.match(src, new RegExp(`${k}_API_KEY: \\$\\{\\{ secrets\\.`), `${f} ${k}`);
  }
});
