import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findExcerptOtherRun, findStoredExcerptOtherRun } = require('./excerpt-other-run');
const quote = 'The players bring a remarkable warmth and wit to this memorable production.';
const review = { outletId: 'ap', bwwExcerpt: quote };
const sibling = { id: 'revival', openingDate: '2011-11-07', reviews: [{ file: 'ap.json', data: { outletId: 'ap', publishDate: '2011-11-08', fullText: `A review. ${quote} More text.` } }] };
const check = (r = review, s = sibling, openingDate = '1976-06-22') => findExcerptOtherRun({ review: r, openingDate, siblings: [s] });
test('finds a quote from a dated review of another run', () => assert.deepEqual(check(), { showId: 'revival', file: 'ap.json' }));
test('keeps transfers, different outlets, wrong sibling dates and short excerpts', () => {
  assert.equal(check(review, sibling, '2011-05-01'), null);
  assert.equal(check({ ...review, outletId: 'nyt' }), null);
  assert.equal(check(review, { ...sibling, reviews: [{ data: { ...sibling.reviews[0].data, publishDate: '1992-01-01' } }] }), null);
  assert.equal(check({ ...review, bwwExcerpt: 'Short quote' }), null);
});
test('does not discard a full review or a linked review dated for its own run', () => {
  assert.equal(check({ ...review, fullText: 'Own body' }), null);
  assert.equal(check({ ...review, url: 'https://example.com/review', publishDate: '1976-06-23' }), null);
});
const second = 'Every number lands with a confidence that the earlier staging never managed to find.';
const withBoth = { ...sibling, reviews: [{ data: { ...sibling.reviews[0].data, fullText: `${quote} Plot summary here. ${second}` } }] };
test('finds an excerpt stitched from two passages, or cut off mid-sentence', () => {
  assert.ok(check({ ...review, bwwExcerpt: `${quote} ... ${second}` }, withBoth));
  assert.ok(check({ ...review, bwwExcerpt: `"${quote.slice(0, 64)}...` }));
});

test('a stock phrase about the title, or a small shared part, is not proof', () => {
  const title = 'Cat on a Hot Tin Roof';
  const stock = "This revival of Tennessee Williams's Cat on a Hot Tin Roof";
  const own = `${stock} finds a ferocious new Maggie, and the whole evening crackles from the first scene to the last.`;
  const older = { ...sibling, reviews: [{ data: { ...sibling.reviews[0].data, fullText: `${stock} is a sleepy affair.` } }] };
  const found = (excerpt) => findExcerptOtherRun({ review: { ...review, bwwExcerpt: excerpt }, openingDate: '1976-06-22', siblings: [older], title });
  assert.equal(found(own), null);
  // Fully covered, but only the title and a few filler words.
  assert.equal(found(stock), null);
});

test('accepts ordinal dates found in review files', () => {
  assert.ok(check(review, { ...sibling, reviews: [{ ...sibling.reviews[0], data: { ...sibling.reviews[0].data, publishDate: 'November 8th, 2011' } }] }));
});

test('a flagged sibling review proves nothing', () => {
  for (const flag of ['wrongProduction', 'wrongShow', 'isRoundupArticle']) {
    const flagged = { ...sibling, reviews: [{ data: { ...sibling.reviews[0].data, [flag]: true } }] };
    assert.equal(check(review, flagged), null, flag);
  }
});

test('an older run whose date Show Score stamped from its opening proves nothing', () => {
  const data = { outletId: 'ap', publishDate: '1992-04-29', source: 'show-score-playwright', url: 'https://example.com/story?ID=KVQ', fullText: quote };
  const older = { id: 'old', openingDate: '1992-04-29', reviews: [{ data }] };
  assert.equal(check(review, older, '2016-10-27'), null);
  assert.ok(check(review, { ...older, reviews: [{ data: { ...data, source: 'dtli' } }] }, '2016-10-27'));
  // The same shape on a newer run is the ordinary case (Robber Bridegroom 2016).
  assert.ok(check(review, { ...older, openingDate: '2016-03-13', reviews: [{ data: { ...data, publishDate: '2016-03-13' } }] }));
});

// The disk lookup and the write chokepoint every writer shares.
const shows = [
  { id: 'godspell-test-1976', title: 'Godspell Fixture', venue: 'Broadhurst', openingDate: '1976-06-22', category: 'broadway' },
  { id: 'godspell-test-2011', title: 'Godspell Fixture', venue: 'Circle in the Square', openingDate: '2011-11-07', category: 'broadway' },
];
function corpus(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'excerpt-other-run-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const s of shows) fs.mkdirSync(path.join(root, s.id));
  fs.writeFileSync(path.join(root, 'godspell-test-2011', 'ap--critic.json'), JSON.stringify(sibling.reviews[0].data));
  return root;
}
const lookup = (rootDir, list = shows) => findStoredExcerptOtherRun({ showId: 'godspell-test-1976', review, rootDir, shows: list, allowListedHere: true });

test('finds the other run on disk, but not a run this show inherits reviews from', (t) => {
  const root = corpus(t);
  assert.deepEqual(lookup(root), { showId: 'godspell-test-2011', file: 'ap--critic.json' });
  const inherits = [{ ...shows[0], priorRuns: [{ id: 'godspell-test-2011' }] }, shows[1]];
  assert.equal(lookup(root, inherits), null);
});

test('a rename or rewrite of a listing already in the show folder is never refused', (t) => {
  const root = corpus(t);
  const here = path.join(root, 'godspell-test-1976', 'ap--old-name.json');
  fs.writeFileSync(here, JSON.stringify(review));
  assert.equal(lookup(root), null);
  // A flagged copy does not reopen the door to the same foreign quote.
  fs.writeFileSync(here, JSON.stringify({ ...review, wrongProduction: true }));
  assert.ok(lookup(root));
});

test('priorRuns by venue and Off-Broadway transfers are not proof; a decades-apart revival is', (t) => {
  const root = corpus(t);
  const [here, there] = shows;
  // Undated venue-only declaration, 35 years apart: still refused.
  const venueOnly = [{ ...here, priorRuns: [{ venue: there.venue }] }, there];
  assert.ok(lookup(root, venueOnly));
  const transfer = [
    { ...here, openingDate: '2013-11-01' },
    { ...there, category: 'off-broadway' },
  ];
  assert.equal(lookup(root, transfer), null);
});

test('safeWriteReview refuses a new excerpt-only file, and still writes updates and full reviews', (t) => {
  const root = corpus(t);
  const showsPath = path.join(root, 'shows.json');
  fs.writeFileSync(showsPath, JSON.stringify({ shows }));
  const script = `
    const { safeWriteReview } = require(${JSON.stringify(require.resolve('./review-write-guard'))});
    const file = ${JSON.stringify(path.join(root, 'godspell-test-1976', 'ap--unknown.json'))};
    const stub = ${JSON.stringify({ showId: 'godspell-test-1976', outletId: 'ap', criticName: 'Unknown', bwwExcerpt: quote })};
    const refused = safeWriteReview(require('path').relative(process.cwd(), file), { ...stub });
    const fs = require('fs');
    const created = fs.existsSync(file);
    const full = safeWriteReview(file, { ...stub, fullText: 'Its own body text.' });
    const update = safeWriteReview(file, { ...stub });
    process.stdout.write(JSON.stringify({ refused, created, full: full.wrote, update: update.wrote }));
  `;
  const out = JSON.parse(execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, SHOWS_JSON_PATH: showsPath }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }));
  assert.equal(out.refused.skipped, 'excerpt-other-run');
  assert.equal(out.refused.siblingFile, 'godspell-test-2011/ap--critic.json');
  assert.equal(out.created, false);
  assert.equal(out.full, true);
  assert.equal(out.update, true);
});
