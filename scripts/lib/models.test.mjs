import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const models = require('./models.js');

test('copy, adjudication and extraction do not use retired Sonnet 4.5', () => {
  for (const name of ['COPY_SONNET', 'ADJUDICATE_SONNET', 'EXTRACTION_SONNET']) {
    assert.equal(typeof models[name], 'string', `${name} must be defined`);
    assert.doesNotMatch(models[name], /^claude-sonnet-4-5(?:-|$)/, name);
  }
});
