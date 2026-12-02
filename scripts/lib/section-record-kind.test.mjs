// BRO-8641: records whose stored text is deliberately ONE show's section of a multi-show page
// (gap-acceptance.js sectionRecordKind) must never be overwritten by a text-recovery writer.
// WaPo browser recovery put the whole four-show Washington Post column back over The Imaginary
// Invalid's verified 137-word column section (contentVerification.columnSectionIsolated, BRO-6880).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'section-record-')));
const SHOWS = path.join(TMP, 'shows.json');
fs.writeFileSync(SHOWS, JSON.stringify([
  { id: 'joe-turners-come-and-gone-2026', title: "Joe Turner's Come and Gone", previewsStartDate: '2026-03-01', openingDate: '2026-03-15' },
]));
process.env.SHOWS_JSON_PATH = SHOWS;
process.env.REVIEW_TEXTS_LOCK_PATH = path.join(TMP, 'review-texts.lock');

const { acceptRecoveredText, sectionRecordKind } = require('./gap-acceptance.js');

const SHOW_ID = 'joe-turners-come-and-gone-2026';
const GOOD = `Joe Turner's Come and Gone returned to the stage this week in a production that finds new urgency in August Wilson's text. `.repeat(30);
const base = (extra = {}) => ({
  showId: SHOW_ID, outletId: 'nytimes', criticName: 'Jesse Green',
  url: 'https://www.nytimes.com/2026/03/16/theater/joe-turners-review.html',
  fullText: 'Short excerpt.', contentTier: 'excerpt', ...extra,
});
const ctx = { showId: SHOW_ID };

test('acceptRecoveredText refuses critic-column section records (their short text is their section)', () => {
  assert.equal(acceptRecoveredText(base({ contentVerification: { isValid: true, columnSectionIsolated: true } }), { rawText: GOOD }, ctx).code, 'column_section');
  assert.equal(acceptRecoveredText(base({ multiShowSectionIsolatedAt: '2026-10-01T00:00:00Z' }), { rawText: GOOD }, ctx).code, 'trimmed_section');
  assert.equal(acceptRecoveredText(base({ contentVerification: { isValid: true } }), { rawText: GOOD }, ctx).accept, true, 'a whole-page verdict is a normal record');
  assert.equal(acceptRecoveredText(base({ fullTextTrimmed: true }), { rawText: GOOD }, ctx).accept, true, 'a page-furniture trim is a normal record');
});

test('sectionRecordKind names every section-record shape', () => {
  assert.equal(sectionRecordKind({ contentVerification: { columnSectionIsolated: true } }), 'column_section');
  assert.equal(sectionRecordKind({ multiShowSplitChild: true }), 'multi_show_split');
  assert.equal(sectionRecordKind({ multiShowSplitParent: true }), 'multi_show_split');
  assert.equal(sectionRecordKind({ multiShowSectionIsolatedAt: '2026-10-01T00:00:00Z' }), 'trimmed_section');
  assert.equal(sectionRecordKind({ multiShowTrim: { at: '2026-10-01' } }), 'trimmed_section');
  assert.equal(sectionRecordKind({ textRecoveryProvenance: { columnSectionIsolated: true } }), 'trimmed_section');
  assert.equal(sectionRecordKind({ fullTextTrimmed: true }), null, 'page-furniture trim is not a section');
  assert.equal(sectionRecordKind({ contentVerification: { isValid: true } }), null);
  assert.equal(sectionRecordKind(null), null);
});

// These writers set fullText themselves (not via acceptRecoveredText), so each must check too.
for (const script of ['recover-wayback-reviews.js', 'recover-wsj-subscriber.js']) {
  test(`${script} refuses section records before it replaces fullText`, () => {
    const src = fs.readFileSync(new URL(`../${script}`, import.meta.url), 'utf8');
    const guard = src.indexOf('.sectionRecordKind(data)');
    assert.ok(guard > 0, `${script} must call sectionRecordKind`);
    assert.ok(guard < src.indexOf('data.fullText = cleanedText'), 'the section check must run before fullText is replaced');
  });
}
