import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { stripTrailingJunk } = require('../../scripts/lib/text-cleaning.js');
const review = 'A thoughtful production rewards its audience with vivid performances. '.repeat(8).trim();

test('removes a trailing incomplete Talkin Broadway social title tag', () => {
  for (const tag of ['<p class="social-title"', "<p class='social-title'", '<P  CLASS="social-title"  ']) {
    assert.equal(stripTrailingJunk(`${review} ${tag}`), review);
  }
});

test('preserves complete tags, prose and short text', () => {
  for (const suffix of ['<p class="social-title">quoted example</p>', 'The social-title label appears in the play.', '<p class="social-title-other"']) {
    assert.equal(stripTrailingJunk(`${review} ${suffix}`), `${review} ${suffix}`);
  }
  assert.equal(stripTrailingJunk('Short review. <p class="social-title"'), 'Short review. <p class="social-title"');
});
