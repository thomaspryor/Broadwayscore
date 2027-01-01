// LIVE-DATA-LANE: reads data/shows.json (untracked core data); data/critic-registry.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-6747: a clean refetch replaces a stored body that is a page dump (a cookie
// banner glued to the article, or a raw HTML document), lifts the old body's
// ensemble rejection, and moves a wrong-outlet junk file to its right slot.
// Fixtures are synthetic (invented prose): review text is copyrighted.
// Run: node --test scripts/lib/junk-body-replace.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createOrMergeReviewFile } = require('./review-file-writer.js');
const { junkBodyReason, isCleanReplacementForJunk, isCleanReplacementForInvalidGarbage } = require('./junk-body.js');

const SHOW = 'synthetic-show-west-end-2026';
const URL1 = 'https://www.whatsonstage.com/news/synthetic-show-at-example-theatre-review_100001/';
const BANNER = [
  'We value your privacy and use cookies to personalise content.',
  'By clicking accept you give consent to all cookies and tracking technologies.',
  'Our partners and vendors process your IP address and device characteristics.',
  'You can opt out of personalised advertising in your privacy settings.',
  'Third parties may build advertising profiles under legitimate interest.',
  'Read our privacy policy and data protection notice for your choices.',
  'Some vendors rely on consent, others on legitimate interest, for data processing.',
  'Manage cookies and GDPR preferences at any time.',
  'Cookies help our third party partners measure personalised content.',
  'Your consent choices apply across our vendors and partners.',
].join(' ');
const ARTICLE = 'The staging of this invented musical is brisk and the lead performance carries the evening with real warmth. '
  + 'The score leans on repetition, and the second act loses its shape before a late recovery. '
  + 'The design is handsome and the band sits well in the mix, though the book never earns its final turn. '
  + 'A mixed but watchable night at the theatre, with a few songs that stay in the head. '.repeat(14);
const HTML = '<!DOCTYPE html><html><head><title>x</title></head><body>'
  + '<div class="a"><span>menu</span><a href="/x">link</a></div>'.repeat(400) + '</body></html>';

function setup(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro6747-'));
  fs.mkdirSync(path.join(dir, SHOW));
  for (const [name, data] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, SHOW, name), JSON.stringify({ showId: SHOW, ...data }, null, 2));
  }
  return dir;
}
const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, SHOW, name), 'utf8'));

test('detector: banner and raw HTML are junk, an article is not', () => {
  assert.equal(junkBodyReason(BANNER + ' ' + ARTICLE), 'consent-banner');
  assert.equal(junkBodyReason(HTML), 'raw-html');
  assert.equal(junkBodyReason(ARTICLE), null);
  assert.equal(isCleanReplacementForJunk(BANNER + ARTICLE, ARTICLE), true);
  assert.equal(isCleanReplacementForJunk(ARTICLE, ARTICLE + ' More words follow here.'), false, 'clean never replaced by clean');
  assert.equal(isCleanReplacementForJunk(BANNER + ARTICLE, BANNER), false, 'junk never replaces junk');
});

test('a clean refetch replaces a banner-prefixed body and voids the old ensemble rejection', () => {
  const name = 'whatsonstage--jane-doe.json';
  const dir = setup({ [name]: {
    outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName: 'Jane Doe', url: URL1, publishDate: '2026-03-11',
    fullText: BANNER + ' ' + ARTICLE, contentTier: 'complete', textFetchedAt: '2026-04-19T18:27:07.386Z',
    rejectionReason: null, rejectedAt: '2026-04-27T09:50:18.718Z', rejectedBy: 'ensemble-scoreability-check',
    rejectionReasoning: 'claude: primarily cookie consent forms',
    llmScore: { score: 56 }, ensembleData: { claudeScore: 42 }, assignedScore: 56, scoreSource: 'llm-ensemble',
  } });
  const input = { outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName: 'Jane Doe', url: URL1, source: 'ingest-urls', fields: { fullText: ARTICLE } };
  createOrMergeReviewFile(SHOW, { ...input }, { reviewTextsDir: dir });
  assert.equal(read(dir, name).fullText, BANNER + ' ' + ARTICLE, 'plain merges still never overwrite a body');
  createOrMergeReviewFile(SHOW, { ...input, replaceBadBody: true }, { reviewTextsDir: dir });
  const d = read(dir, name);
  assert.equal(d.fullText, ARTICLE);
  assert.equal(d.rejectedAt, null);
  assert.equal(d.rejectedBy, null);
  assert.equal(d.rejectionReasoning, null);
  assert.equal(d.llmScore, null, 'score from the old body is parked');
  assert.equal(d.needsRescore, true, 'pipeline rescoring is requested');
});

test('a real stored review is never swapped, and a human rejection survives', () => {
  const name = 'whatsonstage--jane-doe.json';
  const real = ARTICLE + ' The closing number is a showstopper for those who like that sort of thing.';
  const dir = setup({ [name]: {
    outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName: 'Jane Doe', url: URL1, publishDate: '2026-03-11',
    fullText: real, contentTier: 'complete',
  } });
  createOrMergeReviewFile(SHOW, { outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName: 'Jane Doe', url: URL1, replaceBadBody: true, fields: { fullText: ARTICLE } }, { reviewTextsDir: dir });
  assert.equal(read(dir, name).fullText, real);

  const dir2 = setup({ [name]: {
    outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName: 'Jane Doe', url: URL1, publishDate: '2026-03-11',
    fullText: BANNER + ' ' + ARTICLE, contentTier: 'complete', textFetchedAt: '2026-04-19T18:27:07.386Z',
    rejectionReason: 'wrong_production', rejectedAt: '2026-04-27T09:50:18.718Z', rejectedBy: 'manual-triage-bro-71',
  } });
  createOrMergeReviewFile(SHOW, { outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName: 'Jane Doe', url: URL1, replaceBadBody: true, fields: { fullText: ARTICLE } }, { reviewTextsDir: dir2 });
  const d = read(dir2, name);
  assert.equal(d.fullText, ARTICLE);
  assert.equal(d.rejectedBy, 'manual-triage-bro-71', 'human verdict untouched');
});

test('raw-HTML body filed under the wrong outlet moves to the right slot with the clean text', () => {
  const url = 'https://1minutecritic.com/synthetic-review-cost-n-mayor/';
  const wrong = 'broadway-blog--jane-doe.json';
  const dir = setup({ [wrong]: {
    outletId: 'broadway-blog', outlet: 'Broadway Blog', criticName: 'Jane Doe', url, publishDate: '2026-10-01',
    fullText: HTML, contentTier: 'invalid', rejectionReason: 'garbage_text', rejectedBy: 'ensemble-scoreability-check',
    rejectedAt: '2026-10-02T00:00:00.000Z',
  } });
  createOrMergeReviewFile(SHOW, { outletId: 'one-minute-critic', outlet: '1 Minute Critic', criticName: 'Jane Doe', url, source: 'ingest-urls', replaceBadBody: true, fields: { fullText: ARTICLE } }, { reviewTextsDir: dir });
  const files = fs.readdirSync(path.join(dir, SHOW)).sort();
  assert.deepEqual(files, ['one-minute-critic--jane-doe.json'], 'one file for the url, in the right slot');
  const d = read(dir, 'one-minute-critic--jane-doe.json');
  assert.equal(d.outletId, 'one-minute-critic');
  assert.equal(d.fullText, ARTICLE);
  assert.equal(d.rejectionReason, null);
});

test('a teaser never replaces a banner-prefixed body that holds the full article', () => {
  const teaser = ARTICLE.slice(0, 340);
  assert.equal(isCleanReplacementForJunk(BANNER + ' ' + ARTICLE, teaser), false);
  assert.equal(isCleanReplacementForJunk(BANNER + ' ' + ARTICLE, ARTICLE), true);
});

test('an unrejected junk body still has its old score parked and a rescore requested', () => {
  const name = 'whatsonstage--jane-doe.json';
  const dir = setup({ [name]: {
    outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName: 'Jane Doe', url: URL1, publishDate: '2026-03-11',
    fullText: BANNER + ' ' + ARTICLE, contentTier: 'complete', textFetchedAt: '2026-04-19T18:27:07.386Z',
    llmScore: { score: 40 }, ensembleData: { claudeScore: 40 }, assignedScore: 40, scoreSource: 'llm-ensemble',
  } });
  createOrMergeReviewFile(SHOW, { outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName: 'Jane Doe', url: URL1, replaceBadBody: true, fields: { fullText: ARTICLE } }, { reviewTextsDir: dir });
  const d = read(dir, name);
  assert.equal(d.fullText, ARTICLE);
  assert.equal(d.llmScore, null);
  assert.equal(d.needsRescore, true);
});

test('relocation skips a different critic or a human-flagged sibling', () => {
  const url = 'https://1minutecritic.com/synthetic-review-two/';
  const dir = setup({
    'broadway-blog--other-person.json': { outletId: 'broadway-blog', criticName: 'Other Person', url, fullText: HTML, contentTier: 'invalid' },
    'broadway-blog--jane-doe.json': { outletId: 'broadway-blog', criticName: 'Jane Doe', url, fullText: HTML, contentTier: 'invalid', humanReviewScore: 50 },
  });
  createOrMergeReviewFile(SHOW, { outletId: 'one-minute-critic', outlet: '1 Minute Critic', criticName: 'Jane Doe', url, source: 'ingest-urls', replaceBadBody: true, fields: { fullText: ARTICLE } }, { reviewTextsDir: dir });
  assert.equal(read(dir, 'broadway-blog--other-person.json').fullText, HTML);
  assert.equal(read(dir, 'broadway-blog--jane-doe.json').fullText, HTML);
});

// BRO-6716: a browser error page stored as the body is junk; a real review with an error iframe is not.
test('junkBodyReason: browser error page body (TheWrap Imaginary Invalid) is junk, an embedded error in a review is not', () => {
  const { junkBodyReason, isCleanReplacementForJunk, isCleanReplacementForInvalidGarbage } = require('./junk-body.js');
  const frame = 'https://trinitymedia.ai/player/trinity-player.php?pageURL=https%3A%2F%2Fwww.thewrap.com%2Fx&unitType=tts-player';
  const errorBody = `The webpage at ${frame} might be temporarily down or it may have moved permanently to a new web address.`;
  assert.equal(junkBodyReason(errorBody), 'browser-error');
  assert.equal(junkBodyReason("This site can’t be reached ERR_NAME_NOT_RESOLVED"), 'browser-error');
  const review = 'Bill Irwin is a clown of genius, and his Argan in The Imaginary Invalid is a physical marvel from first wheeze to last. '.repeat(6);
  assert.equal(junkBodyReason(`${review} ${errorBody}`), null);
  assert.equal(isCleanReplacementForJunk(errorBody, review), true);
});

test('a short excerpt quoting an error code or "this site can\'t be reached" is not a browser-error body', async () => {
  const { junkBodyReason } = await import('./junk-body.js');
  assert.notEqual(junkBodyReason('The second act turns on a phone screen reading ERR_CONNECTION_REFUSED, a gag that lands.'), 'browser-error');
  assert.notEqual(junkBodyReason('"This site can\'t be reached," sighs the hero, and the audience roared.'), 'browser-error');
});

test('a "this site can\'t be reached" header does not swallow the review prose after it', () => {
  const { junkBodyReason } = require('./junk-body.js');
  const prose = 'Bill Irwin is a clown of genius, and his Argan is a physical marvel from first wheeze to last breath on stage. '.repeat(8);
  assert.notEqual(junkBodyReason(`This site can’t be reached ERR_NAME_NOT_RESOLVED\n${prose}`), 'browser-error');
});

// A stored ad-block wall / script dump on a file already classified invalid is
// replaced by a clean refetch of the same url (Bloodsport Daily Mail, Dec 2026);
// a complete review with the same stray line is never touched.
const WALL = 'Please disable your adBlock to continue reading. ' + '(function(){var r=window[atob("eA==")];return r})();'.repeat(300);
test('invalid garbage body is replaceable by a clean refetch, nothing else is', () => {
  assert.equal(isCleanReplacementForInvalidGarbage({ contentTier: 'invalid', fullText: WALL }, ARTICLE), true);
  assert.equal(isCleanReplacementForInvalidGarbage({ contentTier: 'complete', fullText: WALL }, ARTICLE), false, 'only invalid files');
  assert.equal(isCleanReplacementForInvalidGarbage({ contentTier: 'invalid', fullText: WALL }, ARTICLE.slice(0, 600)), false, 'no teaser-length fetch');
  assert.equal(isCleanReplacementForInvalidGarbage({ contentTier: 'invalid', fullText: WALL }, WALL), false, 'garbage never replaces garbage');
  assert.equal(isCleanReplacementForInvalidGarbage({ contentTier: 'invalid', fullText: ARTICLE }, ARTICLE + ' More.'), false, 'stored body must itself be garbage');
});

// Long enough to classify complete (the swap requires a complete review).
const LONG = ARTICLE + ' ' + ARTICLE;
test('writer: replaceBadBody ingest swaps an invalid garbage body for a clean same-url fetch', () => {
  const DMURL = 'https://www.dailymail.co.uk/tvshowbiz/article-100001/SYNTHETIC-CRITIC-synthetic-show-review.html';
  const dir = setup({ 'daily-mail--synthetic-critic.json': {
    outletId: 'daily-mail', outlet: 'Daily Mail', criticName: 'Synthetic Critic', url: DMURL,
    fullText: WALL, contentTier: 'invalid', contentTierReason: 'Garbage content: Ad blocker message',
  } });
  createOrMergeReviewFile(SHOW, { outletId: 'daily-mail', outlet: 'Daily Mail', criticName: 'Synthetic Critic',
    url: DMURL, source: 'ingest-urls', replaceBadBody: true, fields: { fullText: LONG } }, { reviewTextsDir: dir });
  const d = JSON.parse(fs.readFileSync(path.join(dir, SHOW, 'daily-mail--synthetic-critic.json'), 'utf8'));
  assert.equal(d.fullText, LONG);
  assert.notEqual(d.contentTier, 'invalid');
  assert.ok(!/Ad blocker/.test(d.contentTierReason || ''), 'stale junk reason cleared: ' + JSON.stringify({ r: d.contentTierReason, t: d.contentTier, tr: d.tierReason }));
});

test('writer: invalid garbage body is kept when the fetch is not a complete review', () => {
  const DMURL = 'https://www.dailymail.co.uk/tvshowbiz/article-100002/SYNTHETIC-CRITIC-another-review.html';
  const name = 'daily-mail--synthetic-critic.json';
  const dir = setup({ [name]: { outletId: 'daily-mail', outlet: 'Daily Mail', criticName: 'Synthetic Critic', url: DMURL, fullText: WALL, contentTier: 'invalid', contentTierReason: 'Garbage content: Ad blocker message' } });
  const TEASER = ARTICLE.slice(0, 1100) + ' Subscribe to continue reading this article.';
  createOrMergeReviewFile(SHOW, { outletId: 'daily-mail', outlet: 'Daily Mail', criticName: 'Synthetic Critic', url: DMURL, source: 'ingest-urls', replaceBadBody: true, fields: { fullText: TEASER } }, { reviewTextsDir: dir });
  assert.equal(read(dir, name).fullText, WALL, 'a teaser that is not a complete review never replaces it');
});

// BRO-10322 (reader submission #1268): page one of a two-page Times review plus
// subscription prompts is contentTier 'complete', so the fuller clean fetch was dropped.
const sentences = (tag, n) => Array.from({ length: n }, (_, i) =>
  `In ${tag} scene ${i} the musical finds the actor number ${i * 7} singing about ${tag} matters while the director keeps stage ${i * 3} busy.`).join(' ');
const PAGE_ONE = sentences('opening', 20);
const WHOLE = `${PAGE_ONE} ${sentences('closing', 8)}`;
const REJECTED = {
  outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName: 'Jane Doe', url: URL1, publishDate: '2026-03-11',
  fullText: `Get unlimited access to our site and apps. ${PAGE_ONE} Ticket information and map.`, contentTier: 'complete',
  textFetchedAt: '2026-02-07T22:40:37.176Z', rejectionReason: 'garbage_text', rejectedAt: '2026-03-03T06:00:06.926Z',
  rejectedBy: 'ensemble-scoreability-check', llmScore: { score: 81 }, assignedScore: 81,
};
function ingestOver(stored, fullText, url = URL1) {
  const name = 'whatsonstage--jane-doe.json';
  const dir = setup({ [name]: stored });
  createOrMergeReviewFile(SHOW, { outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName: 'Jane Doe', url, source: 'submit-review-form', replaceBadBody: true, fields: { fullText } }, { reviewTextsDir: dir });
  return read(dir, name);
}

test('a fuller same-url copy replaces a body rejected as garbage_text, lifts the verdict and queues a rescore', () => {
  const d = ingestOver(REJECTED, WHOLE);
  assert.equal(d.fullText, WHOLE);
  assert.equal(d.rejectionReason, null);
  assert.equal(d.rejectedAt, null);
  assert.equal(d.needsRescore, true);
  assert.ok(!d.llmScore, 'the score read from the old body is parked');
});

test('a garbage_text verdict stands when the fetch brings nothing new, another article, or a person ruled', () => {
  for (const [why, stored, text] of [
    ['same junk again', REJECTED, REJECTED.fullText],
    ['paywall cut of the stored text', REJECTED, PAGE_ONE.slice(0, 1500)],
    ['shorter cut with a new promo tail', { ...REJECTED, fullText: WHOLE }, `${PAGE_ONE} ${sentences('sidebar', 5)}`],
    ['same length with a rotated sidebar', { ...REJECTED, fullText: WHOLE }, `${PAGE_ONE} ${sentences('sidebar', 8)}`],
    ['different article', REJECTED, ARTICLE.repeat(4)],
    ['no rejection', { ...REJECTED, rejectionReason: null, rejectedAt: null, rejectedBy: null }, WHOLE],
    ['semantic rejection', { ...REJECTED, rejectionReason: 'wrong_production' }, WHOLE],
    ['human rejection', { ...REJECTED, rejectedBy: 'manual-triage' }, WHOLE],
    ['locked', { ...REJECTED, _locked: true }, WHOLE],
  ]) {
    const d = ingestOver(stored, text);
    assert.equal(d.fullText, stored.fullText, why);
    assert.equal(d.rejectionReason, stored.rejectionReason, why);
  }
  assert.equal(ingestOver(REJECTED, WHOLE, 'https://www.whatsonstage.com/news/other-show-review_200002/').fullText, REJECTED.fullText, 'different url');
});

test('BRO-10453: a page shell rejected as not_a_review is replaced by the same-url article and its verdict lifted', () => {
  const footer = Array.from({ length: 121 }, (_, i) => `footer${i}`).join(' ');
  const stored = { ...REJECTED, fullText: footer, contentTier: 'truncated', rejectionReason: 'not_a_review', llmScore: undefined, assignedScore: undefined };
  const d = ingestOver(stored, WHOLE);
  assert.equal(d.fullText, WHOLE);
  assert.equal(d.rejectionReason, null);
  assert.equal(d.rejectedBy, null);
  assert.equal(d.needsRescore, true);
  assert.equal(ingestOver(stored, WHOLE, 'https://www.whatsonstage.com/news/other-show-review_200002/').fullText, footer, 'different url');
  const tiny = ingestOver({ ...stored, fullText: footer.split(' ').slice(0, 40).join(' ') }, WHOLE);
  assert.equal(tiny.fullText, WHOLE);
  assert.equal(tiny.rejectionReason, null, 'a teaser-sized shell lapses its verdict too');
});

test('BRO-10453: a longer copy of a real non-review keeps its not_a_review verdict', () => {
  const preview = { ...REJECTED, fullText: PAGE_ONE.slice(0, 2000), contentTier: 'truncated', rejectionReason: 'not_a_review' };
  const d = ingestOver(preview, WHOLE);
  assert.equal(d.fullText, WHOLE);
  assert.equal(d.rejectionReason, 'not_a_review');
});

test('a longer copy over a PARTIAL garbage_text body also parks the old score, not just the reason', () => {
  const partial = { ...REJECTED, fullText: PAGE_ONE.slice(0, 1200), contentTier: 'truncated', llmMetadata: { textSource: { type: 'fullText' } } };
  const d = ingestOver(partial, WHOLE);
  assert.equal(d.fullText, WHOLE);
  assert.equal(d.rejectionReason, null);
  assert.equal(d.rejectedAt, null);
  assert.ok(!d.llmScore && d.assignedScore == null, 'old score parked');
});
