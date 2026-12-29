// BRO-10200: re-downloading the identical text must not let the model that was outvoted hide a review again.
// The verifier is stubbed (no LLM call); synthetic prose; writes its own fixture data/shows.json in a temp dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cv = require('../../scripts/lib/content-verifier.js');
let asked = 0;
cv.verifyContent = async () => {
  asked++;
  return { isValid: false, confidence: 'high', articleType: 'preview', articleTypeConfidence: 'high', wrongArticle: true, issues: ['Preview'], reasoning: 'Says who is in it.', verifiedBy: 'llm:claude-haiku' };
};
const { settledRecheckVerdict } = require('../../scripts/lib/settled-recheck-verdict.js');
const { verifyFetchedContent, updateReviewJson } = require('../../scripts/collect-review-texts.js');

const BODY = Array.from({ length: 24 }, (_, i) => `In scene ${i + 1} Jane Roe finds a dry laugh in the widow and the small house leans in to hear it.`).join(' ');
const SETTLED = {
  isValid: true, confidence: 'high', articleType: 'review', articleTypeConfidence: 'high', wrongArticle: false, wrongProduction: false, isFilmTv: false,
  issues: [], reasoning: 'A review.', verifiedBy: 'llm:gemini', verifiedAt: '2026-12-29T08:39:46.708Z', reverifiedFrom: 'stored-fullText',
  contentHash: cv.contentHash(BODY), previousVerification: { verifiedBy: 'llm:claude-haiku', contentHash: cv.contentHash(BODY) },
};
const record = (over = {}) => ({ showId: 'the-widow-regional-2026', outletId: 'broadwayworld', outlet: 'BroadwayWorld', criticName: 'Pat Doe', url: 'https://www.broadwayworld.com/article/Review-THE-WIDOW-20261124', publishDate: '2026-11-24', isNonReview: false, fullText: BODY, contentVerification: { ...SETTLED, ...over } });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro10200-settled-'));
fs.mkdirSync(path.join(dir, 'data'));
fs.writeFileSync(path.join(dir, 'data', 'shows.json'), JSON.stringify({ shows: [{ id: 'the-widow-regional-2026', title: 'The Widow', category: 'regional', openingDate: '2026-11-22' }] }));
const filePath = path.join(dir, 'broadwayworld--pat-doe.json');
process.chdir(dir); // the collector reads data/shows.json relative to cwd
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const review = { filePath, showId: 'the-widow-regional-2026', url: record().url, outlet: 'BroadwayWorld', critic: 'Pat Doe' };
const validation = () => ({ wordCount: 480, valid: true, issues: [] });

test('the same text fetched twice more keeps the settled verdict and asks no model', async () => {
  asked = 0;
  fs.writeFileSync(filePath, JSON.stringify(record()));
  for (let fetchNo = 1; fetchNo <= 2; fetchNo++) {
    const verdict = await verifyFetchedContent(review, { text: BODY, html: '' }, validation());
    assert.equal(verdict.isValid, true);
    await updateReviewJson(review, BODY, validation(), null, 'archive', [], {}, '', verdict);
    const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(saved.contentVerification.verifiedBy, 'llm:gemini');
    assert.equal(saved.contentVerification.reverifiedFrom, 'stored-fullText', `still settled after fetch ${fetchNo}`);
    assert.equal(saved.contentVerification.settledRecheck, undefined);
    assert.notEqual(saved.isNonReview, true);
  }
  assert.equal(asked, 0);
});

test('different text, or a page found at another address, is verified as usual', async () => {
  asked = 0;
  fs.writeFileSync(filePath, JSON.stringify(record()));
  await verifyFetchedContent(review, { text: `Tickets are on sale now. ${BODY}`, html: '' }, validation());
  await verifyFetchedContent(review, { text: BODY, html: '' }, validation(), { discoveredUrl: 'https://example.com/other' });
  assert.equal(asked, 2);
});

test('only a clean verdict two vendors reached settles a text', () => {
  assert.ok(settledRecheckVerdict(record(), BODY));
  for (const over of [
    { reverifiedFrom: undefined }, { clearRefusal: { codes: ['second-opinion'] } }, { isValid: false }, { confidence: 'medium' },
    { articleType: 'preview' }, { wrongProduction: true }, { contentHash: null }, { verifiedBy: 'heuristic' },
    { verifiedBy: 'llm:claude-sonnet' }, { previousVerification: null },
  ]) assert.equal(settledRecheckVerdict(record(over), BODY), null, JSON.stringify(over));
  assert.equal(settledRecheckVerdict({}, BODY), null);
});
