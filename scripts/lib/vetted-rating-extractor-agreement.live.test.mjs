// LIVE-DATA-LANE: re-reads every hand-corrected review text in the private review-texts corpus; runs in check-corpus-drift.yml, not the blocking batch.
// BRO-8350 class guard: the extractor bug behind a hand-corrected rating must stay fixed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { listDisagreements } = require('./vetted-rating-extractor-agreement.js');

test('real corpus (when present): no vetted rating is contradicted by the real extractor', (t) => {
  const root = path.join(process.cwd(), 'data', 'review-texts');
  if (!fs.existsSync(root)) return t.skip('review-texts not checked out');
  const { disagreements } = listDisagreements(root);
  assert.deepEqual(disagreements, [], 'extractor bug behind a hand-corrected rating is still live');
});
