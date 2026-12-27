/**
 * BRO-9885: the outcome of the old-vs-new comparison on the copy pins
 * (scripts/evals/social-reddit-model-check.js, run 2026-12-27). Change a row
 * only with a fresh comparison for that pin.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const models = createRequire(import.meta.url)('../../scripts/lib/models.js');

const OUTCOMES = {
  SOCIAL_WRITER: ['claude-opus-5-6', 'moved: level with 5.5 on 3 shows (2 of 3 clean each, same stray number)'],
  REDDIT_SONNET: ['claude-sonnet-5-5', 'kept: 5.6 had 1 of 3 drafts claim the owner saw a show; 5.5 had 0'],
  NEWSLETTER_WRITER: ['claude-opus-5-5', 'kept: the newsletter writer was not compared'],
};

for (const [pin, [model, why]] of Object.entries(OUTCOMES)) {
  test(`${pin} ${why}`, () => assert.equal(models[pin], model));
}
