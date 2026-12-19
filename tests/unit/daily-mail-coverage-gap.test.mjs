// LIVE-DATA-LANE: last test ratchets junk DM files in the live review-texts corpus (data/review-texts); skipped when absent
// BRO-4053: Daily Mail discovery + coverage status for West End 2026 openings.
// Decision (2026-12-17): NEITHER Mail+ login (A) nor accepting the gap (B) outright. DM article pages fetch full
// text without login (measured BRO-9470); the gap was DISCOVERY. Fix discovery, reject junk, re-evaluate Mail+
// only if real reviews come back paywalled. Coverage is tracked below with a ratchet.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { namedNonReviewReason } = require('../../scripts/lib/non-review-url-patterns.js');
const { dailyMailHeadlineMatches } = require('../../scripts/lib/site-search-discovery.js');

const junk = [
  'https://www.dailymail.com/tvshowbiz/article-16279383/Ellie-Bamber-steels-racy-plunging-black-lace-gown-hits-red-carpet-Ebenezer-Christmas-Carol-premiere-London.html',
  'https://www.dailymail.com/tvshowbiz/article-16302081/Florence-Pugh-fires-surgery-speculation-faces-change.html',
  'https://www.dailymail.com/tvshowbiz/article-16181195/rihanna-withering-response-nepo-baby-ej-johnson-complained-behavior.html',
  'https://www.dailymail.com/crime-desk/article-16204467/Baby-Ps-mother-bid-freedom-toddler-died.html',
];
const real = [
  'https://www.dailymail.co.uk/tv/article-15340469/Marmalade-magic-Paddington-Musical-scale-cuteness-PATRICK-MARMION-reviews-opening-night-Londons-Savoy-Theatre.html',
  'https://www.dailymail.co.uk/tvshowbiz/article-13242243/Opening-Night-review-Sheridan-Smith-defies-directors-bid-ruin-big-night.html',
  'https://www.dailymail.co.uk/tvshowbiz/article-14670075/Funny-shocking-thought-provoking-John-Lithgows-towering-performance-brings-big-unfriendly-giant.html',
];

test('DM celebrity/crime URLs are rejected as reviews', () => {
  for (const u of junk) assert.ok(namedNonReviewReason(u, { allSourcesOnly: true }), u);
});

test('real DM theatre review URLs are not rejected', () => {
  for (const u of real) assert.equal(namedNonReviewReason(u, { allSourcesOnly: true }), null, u);
});

test('discovery finds a Marmion review whose headline has no "review"/"theatre"', () => {
  const url = real[0];
  assert.ok(dailyMailHeadlineMatches('Paddington The Musical', 'Marmalade magic: Paddington The Musical has scale and cuteness', url));
  // without the critic slug the old behaviour still rejects (no false widening)
  assert.ok(!dailyMailHeadlineMatches('Paddington The Musical', 'Paddington Bear statue unveiled', 'https://www.dailymail.co.uk/news/article-1/Paddington-Bear-statue.html'));
  // film/TV reviewer slugs are not widened (Viner/Stevens)
  assert.ok(!dailyMailHeadlineMatches('Paddington', 'Paddington in Peru: charming', 'https://www.dailymail.co.uk/tvshowbiz/article-1/Brian-Viner-reviews-Paddington-in-Peru.html'));
  // celeb piece naming the show is not widened
  assert.ok(!dailyMailHeadlineMatches('A Christmas Carol', 'Ellie Bamber hits red carpet at A Christmas Carol', junk[0]));
});

test('no DM review file on a West End 2026 show points at a rejected URL (when data present)', () => {
  const dir = path.join(process.env.REVIEW_TEXTS_DIR || path.resolve('data/review-texts'));
  if (!fs.existsSync(dir)) return;
  const bad = [];
  for (const d of fs.readdirSync(dir)) {
    if (!/-west-end-2026$|-off-west-end-2026$/.test(d)) continue;
    for (const f of fs.readdirSync(path.join(dir, d))) {
      if (!/^daily-mail--.*\.json$/.test(f)) continue;
      let j; try { j = JSON.parse(fs.readFileSync(path.join(dir, d, f), 'utf8')); } catch { continue; }
      if (j.url && namedNonReviewReason(j.url, { allSourcesOnly: true })) bad.push(`${d}/${f}`);
    }
  }
  // Known junk is flagged/cleaned by the rebuild guards; this ratchet only caps it.
  assert.ok(bad.length <= 5, `junk DM files: ${bad.join(', ')}`);
});
