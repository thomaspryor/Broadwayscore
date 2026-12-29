// BRO-8455 item 1: URL-less NYC Theatre / NYSR roundup excerpts never count on a regional or tour row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isNycRoundupExcerptOnLocalShow } = require('./regional-roundup-excerpt-guard.js');

const PURPOSE = { id: 'purpose-regional-2026', localOnly: true, category: 'regional', market: 'regional' };
const TOUR = { id: 'and-juliet-tour-2024', category: 'tour', market: 'tour' };
const BROADWAY = { id: 'purpose-2025', category: 'broadway', market: 'broadway' };

test('replay purpose-regional-2026: URL-less nyc-theatre excerpt is blocked', () => {
  assert.equal(isNycRoundupExcerptOnLocalShow({ source: 'nyc-theatre', url: null, nycTheatreExcerpt: 'x' }, PURPOSE), true);
});
test('NYSR-sourced URL-less file on a tour row is blocked', () => {
  assert.equal(isNycRoundupExcerptOnLocalShow({ source: 'nysr', url: '' }, TOUR), true);
  assert.equal(isNycRoundupExcerptOnLocalShow({ sources: ['nyc-theatre'] }, TOUR), true);
});
test('the same file on a Broadway row still counts', () => {
  assert.equal(isNycRoundupExcerptOnLocalShow({ source: 'nyc-theatre', url: null }, BROADWAY), false);
});
test('a regional review with a real URL is left to the other guards', () => {
  assert.equal(isNycRoundupExcerptOnLocalShow({ source: 'nyc-theatre', url: 'https://example.com/r', nycTheatreExcerpt: 'x' }, PURPOSE), false);
});
test('an ordinary URL-less regional review (no roundup source) is not touched', () => {
  assert.equal(isNycRoundupExcerptOnLocalShow({ source: 'bww-reviews', url: null }, PURPOSE), false);
});

test('BRO-7702: a London row never counts a URL-less NYC Theatre excerpt (Heathers, Our Town, Jaja\'s)', () => {
  for (const category of ['west-end', 'off-west-end']) {
    const show = { id: 'heathers-the-musical-west-end-2024', category };
    assert.equal(isNycRoundupExcerptOnLocalShow({ source: 'nyc-theatre', url: null, nycTheatreExcerpt: 'x' }, show), true);
    // New York Stage Review covers London openings; another aggregator's excerpt or a real url is its own evidence
    assert.equal(isNycRoundupExcerptOnLocalShow({ source: 'nysr', url: null }, show), false);
    assert.equal(isNycRoundupExcerptOnLocalShow({ source: 'stagedoor', sources: ['stagedoor', 'nyc-theatre'], stagedoorExcerpt: 'x', nycTheatreExcerpt: 'y' }, show), false);
    // a relayed London star rating or a second source keeps the file, with no excerpt of its own
    assert.equal(isNycRoundupExcerptOnLocalShow({ source: 'nyc-theatre', url: null, nycTheatreExcerpt: 'x', aggregatorStars: '4/5' }, show), false);
    assert.equal(isNycRoundupExcerptOnLocalShow({ source: 'nyc-theatre', sources: ['nyc-theatre', 'westendtheatre'], url: null, nycTheatreExcerpt: 'x' }, show), false);
    assert.equal(isNycRoundupExcerptOnLocalShow({ source: 'nyc-theatre', url: 'https://www.theguardian.com/r', nycTheatreExcerpt: 'x' }, show), false);
  }
});

test('class guard: the rebuild calls the guard (reverting the wiring fails this)', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../rebuild-all-reviews.js', import.meta.url), 'utf8');
  assert.match(src, /isNycRoundupExcerptOnLocalShow\(data, showById\[showId\]\)/);
});
