// BRO-9180 class guard: "Live show has ZERO critic reviews on site" must be judged against what the SITE renders
// (reviews.json), not files on disk. 8 cards in 30 days were each a disk-vs-site disagreement patched one shape at a time.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { assessShow, loadSiteReviewCounts } = require('./uncollected-strand.js');

const nowMs = Date.parse('2026-12-10T12:00:00Z');
const show = { id: 's', status: 'open', openingDate: '2026-11-01', previewsStartDate: '2026-10-15' };
const stub = (n) => ({
  file: `o${n}--x.json`,
  review: { url: `https://example.com/${n}`, fullText: '', incompleteReason: 'not_attempted', firstSeenAt: '2026-12-09T00:00:00Z' },
});
const blackoutFiles = [stub(1), stub(2)];

test('baseline: disk-only blackout shape still pages when site count is unknown', () => {
  assert.equal(assessShow(show, blackoutFiles, { nowMs }).totalBlackout, true);
});

test('site already renders critics: no ZERO-on-site page (the title would be false)', () => {
  const r = assessShow(show, blackoutFiles, { nowMs, siteCount: 3 });
  assert.equal(r.totalBlackout, false);
  assert.equal(r.siteCount, 3);
});

test('site renders zero and disk has no text: still a blackout', () => {
  assert.equal(assessShow(show, blackoutFiles, { nowMs, siteCount: 0 }).totalBlackout, true);
});

test('text on disk but nothing on site is surfaced (advisory), not hidden by usable>0', () => {
  const files = [{ file: 'a.json', review: { url: 'https://example.com/a', fullText: 'x'.repeat(500) } }];
  const r = assessShow(show, files, { nowMs, siteCount: 0 });
  assert.equal(r.diskNotOnSite, true);
  assert.equal(r.totalBlackout, false);
  assert.equal(assessShow(show, files, { nowMs, siteCount: 2 }).diskNotOnSite, false);
  assert.equal(assessShow(show, files, { nowMs }).diskNotOnSite, false);
});

test('loadSiteReviewCounts: missing, truncated or garbage file returns null (unknown is never zero)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-truth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const garbage = path.join(dir, 'garbage.json');
  fs.writeFileSync(garbage, '{not json');
  assert.equal(loadSiteReviewCounts(garbage), null);
  const nulls = path.join(dir, 'nulls.json');
  fs.writeFileSync(nulls, JSON.stringify({ reviews: Array.from({ length: 1500 }, () => null) }));
  assert.equal(loadSiteReviewCounts(nulls), null);
  assert.equal(loadSiteReviewCounts(path.join(dir, 'nope.json')), null);
  const small = path.join(dir, 'small.json');
  fs.writeFileSync(small, JSON.stringify({ reviews: [{ showId: 'a' }] }));
  assert.equal(loadSiteReviewCounts(small), null);
  const big = path.join(dir, 'big.json');
  fs.writeFileSync(big, JSON.stringify({ reviews: [...Array.from({ length: 1200 }, (_, i) => ({ showId: i < 1100 ? 'a' : 'b', assignedScore: 80 })), { showId: 'c' }] }));
  const m = loadSiteReviewCounts(big);
  assert.equal(m.get('a'), 1100);
  assert.equal(m.get('b'), 100);
  assert.equal(m.get('c'), undefined, 'unscored row is not rendered, so not on site');
});

test('class guard: the audit script feeds assessShow the site count', () => {
  const src = fs.readFileSync(new URL('../audit-uncollected-live-reviews.js', import.meta.url), 'utf8');
  assert.match(src, /loadSiteReviewCounts\(/);
  assert.match(src, /siteCount:/);
});
