// BRO-8600: structural listicle backstop for the content verifier.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { detectListicle, countNumberedItems } = require('../../scripts/lib/listicle-detector.js');
const fx = (n) => fs.readFileSync(new URL(`../fixtures/${n}`, import.meta.url), 'utf8');

test('Vulture 25-item to-do guide is a listicle (exact shape from the BRO-8600 file)', () => {
  const r = detectListicle(fx('listicle-vulture-to-do.txt'), { showTitle: 'A Kidman Carol' });
  assert.equal(r.isListicle, true);
  assert.equal(r.items, 25);
});

test('genuine review (Stereophonic) is not flagged', () => {
  const r = detectListicle(fx('review-sample-a.txt'), { showTitle: 'Stereophonic' });
  assert.equal(r.isListicle, false);
});

test('review with a short numbered sidebar (Wicked tour, 10 song picks) is not flagged', () => {
  const r = detectListicle(fx('review-sample-b-with-sidebar-list.txt'), { showTitle: 'Wicked' });
  assert.equal(r.isListicle, false);
});

test('years and decimals are not item markers', () => {
  assert.equal(countNumberedItems('Set in 1780. Then 1995. It won 2. Alright. 3.5. Fine'), 0);
});

test('a plain review with no numbering is not flagged', () => {
  assert.equal(detectListicle('A fine night. '.repeat(200), { showTitle: 'X' }).isListicle, false);
});

test('verifyContent overrides an LLM "review/high" verdict on the Vulture guide (BRO-8600 regression)', async () => {
  const { verifyContent } = require('../../scripts/lib/content-verifier.js');
  const wrong = JSON.stringify({ isValid: true, confidence: 'high', wrongArticle: false, articleType: 'review',
    articleTypeConfidence: 'high', wrongProduction: false, isFilmTv: false, truncated: false, issues: [], reasoning: 'review' });
  const provider = { name: 'stub', call: async () => wrong };
  const base = { excerpt: '', showTitle: 'A Kidman Carol', outletName: 'Vulture', criticName: 'The Editors',
    openingDate: '2026-11-30', venue: 'New World Stages', market: 'off-broadway', provider, show: {} };
  const bad = await verifyContent({ ...base, scrapedText: fx('listicle-vulture-to-do.txt') });
  assert.equal(bad.articleType, 'listicle');
  assert.equal(bad.articleTypeConfidence, 'high');
  assert.equal(bad.isValid, false);
  assert.equal(bad.wrongArticle, true);
  const ok = await verifyContent({ ...base, showTitle: 'Stereophonic', scrapedText: fx('review-sample-a.txt') });
  assert.equal(ok.articleType, 'review');
  assert.equal(ok.isValid, true);
});

test('no usable show title never flags (cannot measure mention share)', () => {
  assert.equal(detectListicle(fx('listicle-vulture-to-do.txt'), {}).isListicle, false);
});

test('verifyContent: LLM already says listicle/high but isValid true still gets invalidated', async () => {
  const { verifyContent } = require('../../scripts/lib/content-verifier.js');
  const v = JSON.stringify({ isValid: true, confidence: 'high', wrongArticle: false, articleType: 'listicle', articleTypeConfidence: 'high', issues: [] });
  const r = await verifyContent({ scrapedText: fx('listicle-vulture-to-do.txt'), excerpt: '', showTitle: 'A Kidman Carol', outletName: 'Vulture',
    market: 'off-broadway', provider: { name: 'stub', call: async () => v }, show: {} });
  assert.equal(r.isValid, false);
  assert.equal(r.wrongArticle, true);
});

test('verifyContent: heuristic fallback (LLM returns no JSON) also flags the guide', async () => {
  const { verifyContent } = require('../../scripts/lib/content-verifier.js');
  const r = await verifyContent({ scrapedText: fx('listicle-vulture-to-do.txt'), excerpt: '', showTitle: 'A Kidman Carol', outletName: 'Vulture',
    market: 'off-broadway', provider: { name: 'stub', call: async () => 'no json here' }, show: {} });
  assert.equal(r.articleType, 'listicle');
  assert.equal(r.isValid, false);
});
