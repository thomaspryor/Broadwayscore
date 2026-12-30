// BRO-10203 / RULE21: synthetic print reviews, never the private review corpus.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
after(useShowsFixture([
  { id: 'brigadoon-off-west-end-2025', title: 'Brigadoon', category: 'off-west-end',
    venue: "Regent's Park Open Air Theatre", openingDate: '2025-08-11', closingDate: '2025-09-20' },
  { id: 'guys-and-dolls-west-end-2016', title: 'Guys and Dolls', category: 'west-end',
    venue: 'Savoy Theatre', openingDate: '2016-01-06', closingDate: '2016-03-12' },
]));
const { applyReviewFieldEdit, executeReviewFieldEditIn } = require('../../scripts/lib/review-field-edit.js');
const { mergeOntoDisk } = require('../../scripts/lib/persist-review-snapshot.js');
const { approvedUrlFixListingReason } = require('../../scripts/lib/approved-url-fix.js');
const wrong = 'https://www.broadwayworld.com/seattle/article/Review-BRIGADOON-at-Village-Theatre-20250921';
const correct = 'https://www.broadwayworld.com/article/Review-BRIGADOON-Regents-Park-Open-Air-Theatre-20250812';
const stamp = { fixId: 'bro-10203', at: '2026-12-30T00:00:00Z' };
const body = "A synthetic review at Regent's Park Open Air Theatre. The cast gives a lively and thoughtful performance. ".repeat(20);
const record = (over = {}) => ({
  showId: 'brigadoon-off-west-end-2025', outletId: 'broadwayworld', criticName: 'Aliya Al-Hassan',
  source: 'theatre-record', urlSource: 'serp-recovery', publishDate: '2025-08-12',
  url: wrong, fullText: body, contentTier: 'complete', assignedScore: 73,
  scoreSource: 'llm-v6', llmScore: { score: 73 },
  contentVerification: { isValid: true, reviewedVenue: "Regent's Park Open Air Theatre" }, ...over,
});
const repair = (r, url = correct) => applyReviewFieldEdit(r,
  { field: 'url', oldValue: r.url, newValue: url }, stamp);

test('the checked Brigadoon repair is allowed and remembers the rejected URL', () => {
  const result = repair(record());
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.record.url, correct);
  assert.equal(result.record.approvedFixes.at(-1).oldValue, wrong);
});

test('the repair exception cannot change another review or a human-pinned URL', () => {
  for (const over of [
    { showId: 'brigadoon-1980' }, { criticName: 'Amelia Divine' }, { outletId: 'guardian' },
    { source: 'web' }, { urlSource: 'manual' }, { publishDate: '2025-09-21' },
    { fullText: 'Different production.' }, { contentVerification: {} },
    { urlVerified: true }, { urlManualOverride: true }, { _locked: true },
  ]) assert.equal(repair(record(over)).ok, false, JSON.stringify(over));
  assert.equal(repair(record(), correct + '-another').ok, false);
  assert.equal(repair(record(), 'https://example.com/review').ok, false);
});

function fixture(t, r, filename) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brigadoon-link-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const file = `${r.showId}/${filename}`;
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), JSON.stringify(r));
  return { dir, file, read: () => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) };
}

test('the real executor keeps the print text, date and unanchored text score', t => {
  const r = record();
  const f = fixture(t, r, 'broadwayworld--aliya-al-hassan.json');
  const result = executeReviewFieldEditIn(f.dir, { file: f.file, field: 'url', oldValue: wrong, newValue: correct }, stamp);
  assert.equal(result.ok, true, result.reason);
  const written = f.read();
  assert.equal(written.url, correct);
  for (const key of ['fullText', 'publishDate', 'assignedScore', 'llmScore']) assert.deepEqual(written[key], r[key], key);
  assert.equal(written.needsRefetch, true);
});

test('the Daily Mail cousin clears the wrong link and fetched rating together', t => {
  const r = record({ showId: 'guys-and-dolls-west-end-2016', outletId: 'daily-mail', criticName: 'Quentin Letts',
    publishDate: '2016-01-08', url: 'https://www.dailymail.com/tvshowbiz/article-2731371/Sexy-No-Dolls-delightful-QUENTIN-LETTS-reviews-Guys-Dolls-Chichester.html',
    originalScore: '4/5 stars', originalScoreNormalized: 80, originalScoreSource: 'dailymail-rating-img',
    fullText: 'Synthetic Savoy Theatre review. '.repeat(40), contentVerification: undefined });
  const f = fixture(t, r, 'daily-mail--quentin-letts.json');
  for (const [field, newValue] of [['originalScore', null], ['url', '']]) {
    const result = executeReviewFieldEditIn(f.dir, { file: f.file, field, oldValue: r[field], newValue }, stamp);
    assert.equal(result.ok, true, result.reason);
  }
  const written = f.read();
  assert.equal(written.url, '');
  assert.equal(written.originalScore, null);
  assert.equal(written.originalScoreNormalized, null);
  assert.equal(written.originalScoreCleared, true);
  assert.equal(written.needsRescore, true);
  assert.equal(written.fullText, r.fullText);
  assert.equal(approvedUrlFixListingReason(written, r.url), 'approved-repair-rejected-url');
});

test('rating recovery rejects the whole previously rejected article payload after a clear or replacement', () => {
  for (const newValue of ['', correct]) {
    const disk = record({ url: newValue, approvedFixes: [{ field: 'url', oldValue: wrong, newValue }] });
    const candidate = { ...disk, url: wrong, fullText: 'Wrong production', originalScore: '5/5' };
    const merged = mergeOntoDisk(disk, candidate, disk);
    assert.equal(merged.droppedUrl, true);
    assert.deepEqual(merged.merged, disk);
    // Concurrent recovery started before the approved repair landed.
    const stale = record({ url: '' });
    assert.deepEqual(mergeOntoDisk(stale, { ...stale, url: wrong }, disk).merged, disk);
  }
});

for (const [label, oldUrl] of [
  ['tracking-parameter strip', correct + '?via=twitter_page'],
  ['relative BroadwayWorld path repair', correct.replace('https://www.broadwayworld.com', '')],
]) {
  test(`same-article ${label} keeps recovery payloads eligible`, () => {
    const result = repair(record({ url: oldUrl }));
    assert.equal(result.ok, true, result.reason);
    const disk = result.record;
    assert.equal(disk.approvedFixes.at(-1).oldValue, oldUrl);
    assert.equal(approvedUrlFixListingReason(disk, oldUrl), null);
    const candidate = { ...disk, url: oldUrl, originalScore: '4/5',
      fullText: body + 'More synthetic review text.', pullQuote: 'A lively performance.' };
    const merged = mergeOntoDisk(disk, candidate, disk);
    assert.notEqual(merged.droppedUrl, true);
    for (const key of ['originalScore', 'fullText', 'pullQuote']) {
      assert.equal(merged.merged[key], candidate[key], key);
    }
  });
}

test('unrelated URLs and later explicit re-approvals remain allowed', () => {
  const disk = record({ url: correct, approvedFixes: [{ field: 'url', oldValue: wrong, newValue: correct }] });
  assert.equal(approvedUrlFixListingReason(disk, 'https://www.broadwayworld.com/article/another-review'), null);
  assert.equal(approvedUrlFixListingReason(record(), wrong), null);
  assert.equal(approvedUrlFixListingReason({ ...disk, approvedFixes: [...disk.approvedFixes,
    { field: 'url', oldValue: correct, newValue: wrong }] }, wrong), null);
});
