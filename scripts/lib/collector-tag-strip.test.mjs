// BRO-9435: every review collector strips tags with the shared quote-aware stripTags, never a plain
// <[^>]+> (which stops at a '>' inside a quoted attribute and leaks Jetpack srcset=/data-* text).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { stripTags, stripHtml, stripImgTags } = require('./article-extractor.js');
const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Same Jetpack sample as strip-html-keep-paragraphs-img.test.mjs.
const img = '<img data-attachment-id="1" data-image-description="&lt;p&gt;x&lt;/p&gt; <p>caption > here</p>" data-image-title=\'The "Prom"\' src="https://x.test/a.jpg" srcset="https://x.test/a.jpg 2100w" alt="a">';
const squash = (s) => s.replace(/\s+/g, ' ').trim();

test('Jetpack img leaves no attribute text', () => {
  const out = squash(stripTags(`<p>One.</p>${img}<p>Two.</p>`));
  assert.equal(out, 'One. Two.');
  // The old plain regex leaks the attribute tail; keeps this test honest about what it guards.
  assert.match(squash(`<p>One.</p>${img}<p>Two.</p>`.replace(/<[^>]+>/g, ' ')), /srcset=/);
});

test("unquoted apostrophe in an attribute (alt=Don't) does not swallow later text", () => {
  const html = "<p>Intro</p><img alt=Don't src=a.jpg><p>Para two here.</p><p>Para three isn't bad.</p>";
  assert.equal(squash(stripTags(html)), "Intro Para two here. Para three isn't bad.");
  assert.equal(stripHtml(html), "Intro Para two here. Para three isn't bad.");
});

test('replacement argument: empty string joins inline tags without spaces', () => {
  assert.equal(stripTags('A <em class="x>y">bold</em>ly done', ''), 'A boldly done');
});

test('quoted values with spaces around =, apostrophes inside double quotes, and bare < survive', () => {
  assert.equal(squash(stripTags('<p class = \'x>y\'>Hi</p> a < b')), 'Hi a < b');
  assert.equal(squash(stripTags('<a href="x" title="it\'s">link</a> ok')), 'link ok');
});

test('a truncated tag with many attributes finishes fast (no backtracking blowup)', () => {
  const t0 = Date.now();
  stripTags('<div ' + 'a="1" '.repeat(20000));
  assert.ok(Date.now() - t0 < 1000);
});

test('stripImgTags removes a Jetpack img whole so a <p> split keeps the paragraph intact', () => {
  const html = `<p>Before ${img} after.</p><p>Next.</p>`;
  const paras = [...stripImgTags(html).matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => squash(stripTags(m[1])));
  assert.deepEqual(paras, ['Before after.', 'Next.']);
  assert.equal(stripImgTags('<p>a <imgx>b</p>'), '<p>a <imgx>b</p>');
});

test('collect-review-texts.js extractNewYorkerFromHtml keeps a paragraph that holds a Jetpack img', () => {
  const { extractNewYorkerFromHtml } = require('../collect-review-texts.js');
  const para = 'This is a long enough review paragraph about the production that should be kept by the extractor, with plenty of words.';
  const html = `<html><body><article><div class="body__inner-container"><p>${para} ${img} More here.</p><p>${para} The second isn't short.</p></div></article></body></html>`;
  const out = extractNewYorkerFromHtml(html);
  assert.ok(out.includes('More here.'), out);
  assert.ok(out.includes("The second isn't short."), out);
  assert.doesNotMatch(out, /srcset|data-image|caption/);
});

test('malformed tags drop only themselves, never later paragraphs (ship-check, BRO-9435)', () => {
  for (const bad of ['<img alt="broken>', '<img alt=x="y>', "<img alt=Don't>", '<img alt=\'oops>']) {
    const out = squash(stripTags(`<p>Intro.</p>${bad}<p>Middle.</p><p>"Verdict" remains.</p>`));
    assert.equal(out, 'Intro. Middle. "Verdict" remains.', bad);
  }
});

test('comments and JSON-ish data attributes with a > inside leak nothing', () => {
  assert.equal(squash(stripTags('<!-- wp:paragraph {"placeholder":"Rating > 4/5"} --><p>Body.</p>')), 'Body.');
  assert.equal(squash(stripTags('<div data-cfg={"a":"b>c"}>Body.</div>')), 'Body.');
});

test('many unclosed quoted values stay fast', () => {
  const t0 = Date.now();
  stripTags('<a x= "'.repeat(3000) + 'z');
  assert.ok(Date.now() - t0 < 2000);
});

const COLLECTORS = ['collect-review-texts.js', 'collect-review-texts-v2.js', 'fetch-review-texts.js', 'extract-article.js',
  // BRO-9445: review-body strippers that feed stored fullText/excerpt.
  'extract-dtli-reviews.js', 'recover-wayback-reviews.js', 'fetch-bww-roundups.js', 'fetch-from-wayback.js',
  'scrape-reviews.js', 'fetch-guardian-reviews.js', 'scrape-westendtheatre-roundups.js'];
for (const f of COLLECTORS) {
  test(`${f} has no plain tag-stripper regex and uses stripTags`, () => {
    const src = readFileSync(path.join(scriptsDir, f), 'utf8');
    // Any hand-rolled tag stripper: /<[^>]+>/ or /<[^>]*>/ used in a .replace (plain, quote-unaware).
    const plain = src.split('\n').filter((l) => /\.replace\(\s*\/<\[\^>\][+*]>\//.test(l));
    assert.deepEqual(plain, [], `${f} still strips tags with a plain regex`);
    assert.ok(/\bstripTags\(/.test(src), `${f} does not call stripTags`);
  });
}
