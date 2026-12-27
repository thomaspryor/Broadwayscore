// BRO-9780. The card read these two rows as one duplicated production. They are two
// shows the venue runs side by side (family and adults-only), so both rows stay; the
// real fault was adults-only reviews filed under the family row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { findAdultsVariantMismatch } = require('../../scripts/lib/adults-variant-guard.js');

const FAMILY = 'dick-whittington-and-his-cat-off-west-end-2026';
const ADULTS = 'dick-whittington-adults-only-off-west-end-2026';
const family = { id: FAMILY, title: 'Dick Whittington And His Cat' };
const adults = { id: ADULTS, title: 'Dick Whittington: Adults Only', distinctFrom: [FAMILY] };
const shows = [family, adults];

test('adults-only URLs filed under the family row are routed to the adults row', () => {
  for (const url of [
    'https://www.londonbornandbred.co.uk/post/review-of-dick-whittington-and-his-cat-adults-only-at-the-king-s-head',
    'https://example.com/reviews/dick-whittington-adults-pantomime',
    'https://playstosee.com/reviews/dick-whittington-and-his-cat-adult-version/?utm_source=rss',
    'https://www.westendbestfriend.co.uk/news/review-dick-whittington-and-his-cat-adults-only-kings-head-theatre',
  ]) assert.equal(findAdultsVariantMismatch(url, family, shows)?.routeTo, ADULTS, url);
});

test('family URLs, the adults row itself and unlinked shows are left alone', () => {
  const familyUrl = 'https://www.westendbestfriend.co.uk/news/review-dick-whittington-and-his-cat-family-kings-head-theatre';
  const adultUrl = 'https://example.com/reviews/dick-whittington-adults-only';
  assert.equal(findAdultsVariantMismatch(familyUrl, family, shows), null);
  assert.equal(findAdultsVariantMismatch(adultUrl, adults, shows), null);
  assert.equal(findAdultsVariantMismatch(adultUrl, family, [family, { ...adults, distinctFrom: [] }]), null);
});

// Reads data/shows.json through the writer; skips where core data is absent.
const liveRows = (() => {
  try {
    const all = require('../../data/shows.json').shows;
    return [FAMILY, ADULTS].every((id) => all.some((s) => s.id === id));
  } catch { return false; }
})();

test('the shared writer files an adults-only URL on the adults row, not the family row', { skip: !liveRows }, () => {
  const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');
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
