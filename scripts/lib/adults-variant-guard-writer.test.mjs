// LIVE-DATA-LANE: reads data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-9780: the shared writer files an adults-only URL on the adults row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const FAMILY = 'dick-whittington-and-his-cat-off-west-end-2026';
const ADULTS = 'dick-whittington-adults-only-off-west-end-2026';

// Reads data/shows.json through the writer; skips where core data is absent.
const liveRows = (() => {
  try {
    const all = require('../../data/shows.json').shows;
    return [FAMILY, ADULTS].every((id) => all.some((s) => s.id === id));
  } catch { return false; }
})();

test('the shared writer files an adults-only URL on the adults row, not the family row', { skip: !liveRows }, () => {
  const { createOrMergeReviewFile } = require('./review-file-writer.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adults-variant-'));
  try {
    createOrMergeReviewFile(FAMILY, {
      outletId: 'londonbornandbred', outlet: 'London Born And Bred', criticName: 'Alpha Person',
      url: 'https://www.londonbornandbred.co.uk/post/zz-test-adults-only-review', source: 'outlet-listing-poller',
    }, { reviewTextsDir: dir });
    assert.equal(fs.existsSync(path.join(dir, FAMILY, 'londonbornandbred--alpha-person.json')), false);
    assert.equal(fs.existsSync(path.join(dir, ADULTS, 'londonbornandbred--alpha-person.json')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
