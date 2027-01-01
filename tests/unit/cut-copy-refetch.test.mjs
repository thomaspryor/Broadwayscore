/**
 * BRO-10439: an explicit refetch of a review's own page replaces a stored body that is only part of it. The old page reader
 * stopped at a teaser card mid-article and what it kept ended on a full stop, so the writer called it complete and threw the
 * whole article away. On BLOX local papers it kept nothing but the "follow this author" dialog.
 * Prose is invented: review text is copyrighted. Run: node --test tests/unit/cut-copy-refetch.test.mjs
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
const SHOW = 'an-invented-play-tour-2017';
process.on('exit', useShowsFixture([{ id: SHOW, title: 'An Invented Play', openingDate: '2017-04-27', category: 'tour', status: 'closed' }]));
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
process.env.BSC_CRITIC_REGISTRY_PATH = join(makeTmpDir(after, 'cut-copy-critics-'), 'critic-registry.json');
writeFileSync(process.env.BSC_CRITIC_REGISTRY_PATH, JSON.stringify({ critics: [] }));
const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');
const { junkBodyReason } = require('../../scripts/lib/junk-body.js');

const URL1 = 'https://www.example-gazette.com/arts/an-invented-play-review/article_1.html';
const scene = (tag, n) => Array.from({ length: n }, (_, i) =>
  `In ${tag} scene ${i} the musical finds the actor number ${i * 7} singing about ${tag} matters while the director keeps stage ${i * 3} busy.`).join(' ');
const OPENING = scene('opening', 20);
const closing = (n) => Array.from({ length: n }, (_, i) =>
  `By the ending number ${i * 11} nobody doubts verdict ${i}, since her voice alone lifts chorus ${i * 5} well above an ordinary touring night.`).join(' ');
const WHOLE = `${OPENING} ${closing(8)}`;
const BOX = 'Pat Example Author email Follow Pat Example Close Get email notifications on {{subject}} daily! Your notification has been saved. '
  + 'There was a problem saving your notification. {{description}} Email notifications are only sent once a day, and only if there are new matching items. '
  + "Save Manage followed notifications Close Followed notifications Please log in to use this feature Log In Don't have an account? Sign Up Today";
const CUT = { outletId: 'example-gazette', outlet: 'Example Gazette', criticName: 'Pat Example', url: URL1, publishDate: '2017-05-01', source: 'submit-review-form',
  fullText: OPENING, contentTier: 'complete', textFetchedAt: '2026-02-07T22:40:37.176Z', assignedScore: 57, llmScore: { score: 57 }, llmMetadata: { textSource: { type: 'fullText', status: 'complete' } } };

function refetch(t, stored, fullText, url = URL1, extra = { replaceBadBody: true }) {
  const dir = makeTmpDir(t, 'cut-copy-');
  const file = join(dir, SHOW, 'example-gazette--pat-example.json');
  mkdirSync(join(dir, SHOW));
  writeFileSync(file, JSON.stringify({ showId: SHOW, ...stored }));
  createOrMergeReviewFile(SHOW, { outletId: CUT.outletId, outlet: CUT.outlet, criticName: CUT.criticName, url, source: 'ingest-urls', ...extra, fields: { fullText, textFetchedAt: '2027-01-01T18:00:00.000Z' } }, { reviewTextsDir: dir });
  return JSON.parse(readFileSync(file, 'utf8'));
}

test('the whole article replaces a cut copy that reads as complete, and the score is queued to be redone', (t) => {
  const d = refetch(t, CUT, WHOLE);
  assert.equal(d.fullText, WHOLE);
  assert.equal(d.needsRescore, true);
  assert.equal(d.assignedScore, 57, 'the old score stays up until the new one lands');
});

test('the stored body stands when the fetch is not plainly a fuller copy, or a person ruled', (t) => {
  for (const [why, stored, text, url, extra] of [
    ['hardly longer', { ...CUT, fullText: WHOLE }, `${WHOLE} Tickets for this touring engagement remain on sale until the closing weekend in late autumn.`],
    ['another article', CUT, scene('other', 40)],
    ['half of it missing', CUT, `${OPENING.slice(0, OPENING.length / 2)} ${closing(30)}`],
    ['different url', CUT, WHOLE, 'https://www.example-gazette.com/arts/another-show/article_2.html'],
    ['not an explicit refetch', CUT, WHOLE, URL1, {}],
    ['whole review plus teaser headlines', { ...CUT, fullText: WHOLE }, `${WHOLE}\n${Array.from({ length: 60 }, (_, i) => `Six more shows number ${i} to see this spring`).join('\n')}`],
    ['one show\'s part of a shared article', { ...CUT, multiShowSplitChild: true }, WHOLE],
    ['rejected with no reason kept', { ...CUT, rejectedBy: 'manual-triage', rejectedAt: '2026-03-03T06:00:06.926Z' }, WHOLE],
    ['locked', { ...CUT, _locked: true }, WHOLE],
    ['scored by a person', { ...CUT, humanReviewScore: 60 }, WHOLE],
    ['rejected by the models', { ...CUT, rejectionReason: 'wrong_production', rejectedBy: 'ensemble-scoreability-check', rejectedAt: '2026-03-03T06:00:06.926Z' }, WHOLE],
  ]) assert.equal(refetch(t, stored, text, url, extra).fullText, stored.fullText, why);
});

test('a review kept off the site takes the text but never a rescore flag that could not drain', (t) => {
  const d = refetch(t, { ...CUT, isRoundupArticle: true }, WHOLE);
  assert.equal(d.fullText, WHOLE);
  assert.ok(!d.needsRescore);
});

test('a "follow this author" box stored as the review gives way to the article', (t) => {
  const { assignedScore, llmScore, llmMetadata, ...unscored } = CUT;
  assert.equal(junkBodyReason(BOX), 'follow-box');
  assert.equal(junkBodyReason(`${WHOLE} ${BOX}`), null, 'the same box under a whole review is only a footer');
  assert.equal(refetch(t, { ...unscored, fullText: BOX, contentTier: 'truncated' }, WHOLE).fullText, WHOLE);
});
