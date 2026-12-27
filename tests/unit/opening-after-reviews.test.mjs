// BRO-10089: a show two critics at its own venue reviewed days before the stored opening has a wrong date, and the
// labels importers put on a review's date must count as estimates everywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findReviewsBeforeOpening, namesVenue } = require('../../scripts/lib/opening-date-contradiction');
const { isUnconfirmedDateSource } = require('../../scripts/lib/date-source-confidence');
const { SEEDED_SOURCES } = require('../../scripts/lib/uk-regional-opening-date');
const { estimateKind } = require('../../scripts/lib/opening-date-settlement');

const show = { id: 'twelfth-night-regional-2025', title: 'Twelfth Night', venue: 'Royal Shakespeare Theatre, Stratford-upon-Avon', category: 'regional', openingDate: '2025-01-12' };
const review = (outletId, publishDate, fullText = 'At the Royal Shakespeare Theatre this Twelfth Night glows. '.repeat(20)) => ({ outletId, publishDate, fullText, url: `https://${outletId}.example/r` });
const early = [review('guardian', '2024-12-16'), review('british-theatre', '2024-12-13'), review('late', '2025-01-12')];

test('two outlets at the venue more than 3 days before the opening are flagged', () => {
  const f = findReviewsBeforeOpening(show, early);
  assert.equal(f.pressNight, '2024-12-13');
  assert.equal(f.outlets, 2);
});
test('one outlet, the same outlet twice, or reviews within 3 days are not', () => {
  assert.equal(findReviewsBeforeOpening(show, early.slice(1)), null);
  assert.equal(findReviewsBeforeOpening(show, [review('a', '2024-12-13'), review('a', '2024-12-14')]), null);
  assert.equal(findReviewsBeforeOpening(show, [review('a', '2025-01-09'), review('b', '2025-01-10')]), null);
});
test('reviews of another theatre, of the preview period, or of an earlier run are not', () => {
  assert.equal(findReviewsBeforeOpening(show, early.map((r) => ({ ...r, fullText: 'At the Crucible in Sheffield. '.repeat(20) }))), null);
  assert.equal(findReviewsBeforeOpening({ ...show, previewsStartDate: '2024-12-05' }, early), null);
  assert.ok(findReviewsBeforeOpening({ ...show, previewsStartDate: '2025-01-12' }, early), 'previews copied from the opening hide nothing');
});
test('the venue matches without its article, town or "Theatre"', () => {
  assert.ok(namesVenue({ venue: 'The Royal Exchange Theatre, Manchester' }, 'a new Lear at the Royal Exchange'));
  assert.ok(!namesVenue({ venue: '' }, 'anything'));
  assert.ok(!namesVenue({ venue: 'Hope Theatre, London' }, 'she hopes for more'));
  assert.ok(!namesVenue({ venue: 'Hope Theatre, London' }, 'I hope it returns'));
  assert.ok(namesVenue({ venue: 'Hope Theatre, London' }, 'a new play at the Hope Theatre'));
});
test('every label an importer puts on a review date is an estimate for all date writers', () => {
  const written = ['scripts/city-finder-stage.js', 'scripts/lib/orphan-auto-draft.js', 'scripts/lib/tic-stage.js', 'scripts/lib/bww-review-add.js', 'scripts/lib/owe-guardian-staging.js']
    .flatMap((f) => [...fs.readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8').matchAll(/'([a-z-]*(?:first-review|review-date|review-dates|guardian-review)[a-z-]*)'/g)].map((m) => m[1]));
  assert.ok(new Set(written).size >= 5, `labels found: ${written}`);
  for (const label of [...written, ...SEEDED_SOURCES]) {
    assert.ok(isUnconfirmedDateSource({ category: 'regional', openingDateSource: label }), `${label} counts as confirmed`);
    assert.equal(estimateKind({ openingDateSource: label }), 'review', label);
  }
});
test('no script stores a review-date label that nothing knows is an estimate', () => {
  // Press nights worked out from a whole review cluster, or stated in a review's words, are not a review's own date.
  const DERIVED = /^(?:review-derived-press-night|inferred-from-reviews(?:-mode|-reverse)?|bww-review-text(?::first-performance)?)$/;
  const dir = new URL('../../scripts/', import.meta.url);
  const unknown = [];
  for (const f of fs.readdirSync(dir, { recursive: true })) {
    if (!/\.(?:js|mjs|ts)$/.test(f) || /test\.|node_modules|^fixes/.test(f)) continue;
    for (const line of fs.readFileSync(new URL(f, dir), 'utf8').split('\n')) {
      if (!/openingDateSource['"]?\s*(?::|=(?!=))/.test(line)) continue;
      for (const [, label] of line.matchAll(/'([a-z0-9:-]*(?<!p)review[a-z0-9:-]*)'/g)) if (!DERIVED.test(label) && !SEEDED_SOURCES.has(label)) unknown.push(`${f}: ${label}`);
    }
  }
  assert.deepEqual(unknown, []);
});
