/**
 * BRO-10032: WhatsOnStage prints its star rating as images, so it never reaches the extracted text. The
 * writers held the page and threw it away: about 150 live reviews were scored from words alone (Hamilton UK
 * tour, 5/5 on the page, showed 79). Every writer that saves a fetched body must also keep the page's star.
 * Drives the real writers (CLAUDE.md §15).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bro10032-')));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const SHOW = { id: 'joe-turners-come-and-gone-west-end-2026', title: "Joe Turner's Come and Gone", category: 'west-end', previewsStartDate: '2026-03-01', openingDate: '2026-03-15', closingDate: '2026-08-30' };
process.env.SHOWS_JSON_PATH = path.join(TMP, 'shows.json');
process.env.REVIEW_TEXTS_LOCK_PATH = path.join(TMP, 'review-texts.lock');
fs.writeFileSync(process.env.SHOWS_JSON_PATH, JSON.stringify([SHOW]));
process.env.BSC_CRITIC_REGISTRY_PATH = path.join(TMP, 'critic-registry.json');
fs.writeFileSync(process.env.BSC_CRITIC_REGISTRY_PATH, JSON.stringify({ critics: {} }));

const { captureStarFromTextOrPage } = require('../../scripts/lib/published-star-capture.js');
const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');
const { recoverReviewText } = require('../../scripts/lib/gap-acceptance.js');
const { isCandidate } = require('../../scripts/backfill-html-only-ratings.js');

const URL_A = 'https://www.whatsonstage.com/news/joe-turners-come-and-gone-review_1700001/';
const BODY = "Joe Turner's Come and Gone returned to the stage this week in a production that finds new urgency in August Wilson's text. ".repeat(30);
const stars = (n) => '<img src="/img/yellow.png">'.repeat(n) + '<img src="/img/star-grey.png">'.repeat(5 - n);
const page = (n, title = SHOW.title) => `<html><body>www.whatsonstage.com<h1>${title} review</h1><div class="article-star-rating-container">${stars(n)}</div><p>${BODY}</p></body></html>`;

let n = 0;
const newDir = () => { const d = path.join(TMP, `c${++n}`); fs.mkdirSync(d); return d; };
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const base = { outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName: 'Matt Barton', url: URL_A, publishDate: '2026-03-16' };
const ingest = (dir, html, extra = {}) => createOrMergeReviewFile(SHOW.id, { ...base, source: 'ingest-urls', html, fields: { fullText: BODY, ...extra } }, { reviewTextsDir: dir });
function stored(extra = {}) {
  const dir = newDir();
  fs.mkdirSync(path.join(dir, SHOW.id));
  const f = path.join(dir, SHOW.id, 'whatsonstage--matt-barton.json');
  fs.writeFileSync(f, JSON.stringify({ showId: SHOW.id, ...base, source: 'ingest-urls', sources: ['ingest-urls'], fullText: BODY, contentTier: 'complete', ...extra }));
  return { dir, f };
}

describe('the shared save step keeps the page star', () => {
  test('new file', () => {
    const r = ingest(newDir(), page(5));
    const d = read(r.filepath);
    assert.equal(d.originalScore, '5/5 stars');
    assert.equal(d.originalScoreNormalized, 100);
    assert.equal(d.originalScoreSource, 'wos-star-images');
    assert.equal(d.scoreExtractedFrom, 'scraped-html');
  });
  test('same review fetched again onto a file saved without its star', () => {
    const { dir, f } = stored();
    assert.equal(ingest(dir, page(4)).action, 'updated');
    assert.equal(read(f).originalScore, '4/5 stars');
  });
  test('a page at another url never lends its star', () => {
    const { dir, f } = stored();
    createOrMergeReviewFile(SHOW.id, { ...base, url: 'https://www.whatsonstage.com/news/something-else_1700999/', source: 'ingest-urls', html: page(1), fields: {} }, { reviewTextsDir: dir });
    assert.ok(!read(f).originalScore);
  });
  test('one section cut from a multi-show page', () => {
    const r = createOrMergeReviewFile(SHOW.id, { ...base, source: 'ingest-urls', html: page(5), sectionOfPage: true, fields: { fullText: BODY } }, { reviewTextsDir: newDir() });
    assert.ok(!read(r.filepath).originalScore);
  });
  test('an existing or deliberately cleared rating is left alone', () => {
    for (const extra of [{ originalScore: '3/5 stars', originalScoreNormalized: 60 }, { originalScoreCleared: true }]) {
      const { dir, f } = stored(extra);
      ingest(dir, page(5));
      assert.equal(read(f).originalScore, extra.originalScore);
    }
  });
});

describe('what the page read refuses', () => {
  const rec = () => ({ showId: SHOW.id, ...base, fullText: BODY });
  test("another show's review that names this one only in its sidebar", () => {
    const other = page(5, 'Other Play').replaceAll(BODY, 'Other Play is a delight. '.repeat(60))
      .replace('</body>', `<aside>Related: ${SHOW.title}</aside></body>`);
    const d = { ...rec(), fullText: 'A short text about the evening. '.repeat(20) };
    assert.equal(captureStarFromTextOrPage(d, other, { show: SHOW }), false);
    assert.equal(d.originalScore ?? null, null);
  });
  test('a page that never names the show', () => {
    const html = page(5, 'Other Play').replaceAll(BODY, 'Some other play entirely.');
    assert.equal(captureStarFromTextOrPage(rec(), html, { show: SHOW }), false);
  });
  test('one section of a multi-show page', () => {
    assert.equal(captureStarFromTextOrPage(rec(), page(5), { show: SHOW, sectionOfPage: true }), false);
    assert.equal(captureStarFromTextOrPage({ ...rec(), multiShowSectionIsolatedAt: '2026-01-01' }, page(5), { show: SHOW }), false);
  });
  test('a record the site does not use', () => {
    assert.equal(captureStarFromTextOrPage({ ...rec(), wrongProduction: true }, page(5), { show: SHOW }), false);
  });
  test('no page', () => assert.equal(captureStarFromTextOrPage(rec(), null, { show: SHOW }), false));
});

test('a recovered text keeps the star of the page it came from', () => {
  const { f } = stored({ fullText: 'Short excerpt.', contentTier: 'excerpt' });
  const r = recoverReviewText({ filePath: f, rawText: BODY, pageHtml: page(5), labels: { fetchMethod: 'gap-recovery-refetch-free', sourceMethod: 't' } });
  assert.equal(r.ok, true, r.reason);
  assert.equal(read(f).originalScore, '5/5 stars');
});

test('every caller that recovers text from a fetched page hands the page over', () => {
  const src = (p) => fs.readFileSync(path.join(import.meta.dirname, '..', '..', p), 'utf8');
  for (const p of ['scripts/gap-recovery-driver.js', 'scripts/recover-serp-text.js', 'scripts/lib/browser-recovery-helpers.js']) assert.match(src(p), /pageHtml:/, p);
  assert.match(src('scripts/recover-wayback-reviews.js'), /captureStarFromTextOrPage\(data, html/);
});

test('the backfill reaches ingest-urls files, regional shows included, and skips section records', () => {
  const rec = { showId: SHOW.id, ...base, source: 'ingest-urls', fetchMethod: 'playwright', fullText: BODY, contentTier: 'complete' };
  assert.equal(isCandidate(rec, SHOW, 'x.json'), true);
  assert.equal(isCandidate(rec, { ...SHOW, category: 'regional' }, 'x.json'), true);
  assert.equal(isCandidate({ ...rec, source: 'gather', fetchMethod: 'gap-recovery-refetch-free' }, SHOW, 'x.json'), true);
  assert.equal(isCandidate({ ...rec, multiShowSplitChild: true }, SHOW, 'x.json'), false);
  assert.equal(isCandidate({ ...rec, source: 'gather' }, SHOW, 'x.json'), false, 'a collector-fetched page was already read');
});
