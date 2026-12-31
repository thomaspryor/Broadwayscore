// BRO-10312: tag-list footers on StageSceneLA and All Edinburgh Theatre texts. All text is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { stripOutletTagFooter } = require('./outlet-tag-footer.js');
const { trimAndRegrade } = require('./onceaweek-footer.js');
const { extractArticleText } = require('./article-extractor.js');

const BODY = 'The cast is terrific and the staging is sharp.\n\nExample Theatre, 1 Main St., Los Angeles. www.example.org';
const LA = `${BODY}\n\n–Steven Stanley June 7, 2026 Photos: A Person\n\nVisit www.theatreinla.com/nowplayingrs.php for a review roundup of what’s now playing in theaters around Los Angeles.\n\nTags: Some Playwright , Los Angeles Theater Review`;
const ED = 'A fine evening.\n\nTags: A Name , Review , Theatre\n\n-– Affiliate links –- Using these links supports Æ\n\nConnect with us on the following social media platforms.';

test('cuts the byline, promo and tag lines and nothing else', () => {
  assert.equal(stripOutletTagFooter('stagescenela', LA), BODY);
  assert.equal(stripOutletTagFooter('alledinburghtheatre', ED), 'A fine evening.');
});

test('never cuts when prose follows a footer-like line, or for another outlet', () => {
  assert.equal(stripOutletTagFooter('stagescenela', `Good.\n\nTags: a , b\n\nThe second act is better still.`), null);
  assert.equal(stripOutletTagFooter('stagescenela', BODY), null);
  assert.equal(stripOutletTagFooter('nytimes', LA), null);
  assert.equal(stripOutletTagFooter('toString', LA), null);
  assert.equal(stripOutletTagFooter(undefined, LA), null);
  assert.equal(stripOutletTagFooter('stagescenela', 'Tags: only , a , list'), null);
});

test('a stored row is trimmed with its own breadcrumb, and a locked row is left alone', () => {
  const options = { strip: (t) => stripOutletTagFooter('stagescenela', t), reason: 'tag list' };
  const out = trimAndRegrade({ outletId: 'stagescenela', fullText: LA, wordCount: 99 }, '2026-12-31T00:00:00Z', options);
  assert.equal(out.fullText, BODY);
  assert.equal(out.wordCount, BODY.split(/\s+/).length);
  assert.match(JSON.stringify(out.fullTextTrimmed), /tag list/);
  assert.equal(trimAndRegrade({ fullText: LA, _locked: true }, '2026-12-31T00:00:00Z', options), null);
});

test('new fetches stop before the tag list', () => {
  const para = 'The cast is terrific and the staging is sharp throughout the evening. '.repeat(8).trim();
  // The page shape the live site serves: the review's paragraphs, then the tag paragraph.
  const html = `<body><div class="x">${`<p>${para}</p>\n`.repeat(3)}<p>Tags: Some Playwright , Los Angeles Theater Review</p>\n</div></body>`;
  const text = extractArticleText(html, 'www.stagescenela.com');
  assert.ok(text.includes('terrific'));
  assert.doesNotMatch(text, /Tags:/);
});

test('the stored-text script covers these outlets', () => {
  const src = readFileSync(new URL('../strip-onceaweek-footer.js', import.meta.url), 'utf8');
  assert.match(src, /footerRuleFor\(f\)/);
  assert.match(src, /stripOutletTagFooter/);
});

test('the collector trims at its save point, whichever fetch path got the text', () => {
  const src = readFileSync(new URL('../collect-review-texts.js', import.meta.url), 'utf8');
  assert.match(src, /async function updateReviewJson\([^\n]*\{\n[^\n]*\n  text = stripOutletTagFooter\(/);
});
