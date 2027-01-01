// BRO-10369: checked opening reviews must be recoverable from a later same-run article.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opening-review-restore-'));
const cases = [
  {
    showId: 'on-the-town-2014', title: 'On the Town', openingDate: '2014-10-16',
    outletId: 'washpost', criticName: 'Peter Marks', file: 'washpost--peter-marks.json', score: 63,
    opening: 'https://www.washingtonpost.com/entertainment/theater_dance/on-the-town-on-broadway-young-sailors-take-manhattan/2014/10/17/8c8f4e5e-5649-11e4-809b-8cc0a295c773_story.html',
    later: 'https://www.washingtonpost.com/entertainment/theater_dance/misty-copeland-brings-star-power-to-on-the-town/2015/08/26/706a5914-4bad-11e5-bfb9-9736d04fc8e4_story.html?wprss=rss_theater_dance',
  },
  {
    showId: 'my-fair-lady-2018', title: 'My Fair Lady', openingDate: '2018-04-19',
    outletId: 'nytimes', criticName: 'Jesse Green', file: 'nytimes--jesse-green.json', score: 88,
    opening: 'https://www.nytimes.com/2018/04/19/theater/my-fair-lady-review-lincoln-center-lauren-ambrose.html',
    later: 'https://www.nytimes.com/2019/01/27/theater/my-fair-lady-review.html',
  },
];
const fixtures = {
  'outlet-registry.json': { outlets: {
    washpost: { displayName: 'The Washington Post', domain: 'washingtonpost.com' },
    nytimes: { displayName: 'The New York Times', domain: 'nytimes.com' },
  } },
  'auto-critic-aliases.json': {},
  'shows.json': { shows: cases.map(c => ({ id: c.showId, title: c.title, openingDate: c.openingDate, category: 'broadway' })) },
};
for (const [name, value] of Object.entries(fixtures)) fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
const previousShowsPath = process.env.SHOWS_JSON_PATH;
process.env.SHOWS_JSON_PATH = path.join(dir, 'shows.json');
const readFileSync = fs.readFileSync;
const unexpectedReads = [];
fs.readFileSync = function(file, ...args) {
  const absolute = typeof file === 'string' ? path.resolve(file) : '';
  for (const name of Object.keys(fixtures)) {
    if (absolute === path.join(root, 'data', name)) return readFileSync.call(this, path.join(dir, name), ...args);
  }
  if (absolute.startsWith(path.join(root, 'data') + path.sep)) {
    unexpectedReads.push(absolute);
    throw new Error(`Unexpected live-data read: ${absolute}`);
  }
  return readFileSync.call(this, file, ...args);
};
after(() => {
  fs.readFileSync = readFileSync;
  if (previousShowsPath === undefined) delete process.env.SHOWS_JSON_PATH;
  else process.env.SHOWS_JSON_PATH = previousShowsPath;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  assert.deepEqual(unexpectedReads, [], 'all data reads use fixtures');
});

const { applyReviewFieldEdit, executeReviewFieldEditIn } = require('../../scripts/lib/review-field-edit.js');
const { mergeReviews } = require('../../scripts/lib/review-normalization.js');
const { isUrlCorrectedRefetch } = require('../../scripts/lib/url-corrected-refetch.js');
const stamp = { fixId: 'bro-10369', at: '2027-01-01T00:00:00Z' };
function record(c) {
  return {
    showId: c.showId, outletId: c.outletId, criticName: c.criticName, url: c.later,
    source: 'web-search', sources: ['web-search', 'show-score'],
    urlUpdatedFrom: c.opening, _urlChangedClear: { from: c.opening, to: c.later.replace('https:', 'http:') },
    fullText: `This fictional later review of ${c.title} discusses a replacement cast. `.repeat(30),
    assignedScore: c.score, llmScore: { score: c.score }, contentTier: 'complete',
    contentVerification: { isValid: true, articleType: 'review' }, needsRefetch: false,
    llmPullQuote: 'An invented quotation about the replacement cast.',
    archivePath: 'old-article.html', archiveOrgUrl: `https://web.archive.org/web/20261115000000/${c.later}`,
    archiveOrgTimestamp: '20261115000000', fetchMethod: 'archive', wordCount: 700,
  };
}
const action = c => ({ type: 'review-field-edit', file: `${c.showId}/${c.file}`, field: 'url', oldValue: c.later, newValue: c.opening });

for (const c of cases) {
  test(`${c.showId}: restore through the writer, clear the later article and queue collection`, () => {
    const before = record(c);
    if (c.outletId === 'nytimes') Object.assign(before, { urlVerified: true, urlVerifiedAuto: true });
    fs.mkdirSync(path.join(dir, c.showId), { recursive: true });
    const file = path.join(dir, c.showId, c.file);
    fs.writeFileSync(file, JSON.stringify(before));
    const result = executeReviewFieldEditIn(dir, action(c), stamp);
    assert.equal(result.ok, true, result.reason);
    const restored = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(restored.url, c.opening);
    for (const field of ['fullText', 'assignedScore', 'llmScore', 'contentVerification', 'llmPullQuote', 'archivePath', 'archiveOrgUrl', 'archiveOrgTimestamp', 'fetchMethod', 'wordCount']) {
      assert.equal(restored[field] == null, true, `old article must not retain ${field}`);
    }
    assert.equal(isUrlCorrectedRefetch(restored), true);
    assert.equal(restored.approvedFixes.at(-1).oldValue, c.later);
    const merged = mergeReviews(restored, before, {}, {
      showId: c.showId, show: fixtures['shows.json'].shows.find(s => s.id === c.showId),
      showDir: path.dirname(file), file: c.file,
    });
    assert.equal(merged.url, c.opening, 'a later discovery cannot put the rejected article back');
    assert.equal(merged.fullText == null, true, 'the rejected body cannot return either');
  });
}

test('restoration refuses unrelated, stale, unproven and human-pinned records', () => {
  for (const c of cases) {
    for (const change of [
      { showId: 'another-show-2014' }, { outletId: 'variety' }, { criticName: 'Another Critic' },
      { _urlChangedClear: undefined }, { _urlChangedClear: { from: c.opening, to: c.opening } },
      { urlUpdatedFrom: 'https://example.org/another-review' },
      { urlManualOverride: true }, { urlVerified: true }, { _locked: true },
    ]) assert.equal(applyReviewFieldEdit({ ...record(c), ...change }, action(c), stamp).ok, false, JSON.stringify(change));
    assert.equal(applyReviewFieldEdit(record(c), { ...action(c), oldValue: c.opening }, stamp).ok, false, 'compare-and-set');
    assert.equal(applyReviewFieldEdit(record(c), { ...action(c), newValue: `${c.opening}?unapproved=1` }, stamp).ok, false, 'exact approved destination');
  }
});
