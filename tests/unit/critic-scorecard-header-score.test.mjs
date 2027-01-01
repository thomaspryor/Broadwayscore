// Owner 2026-12-31 (BRO-10431): the Critic Scorecard card carries the show's critic score at its top right, so the
// reviews read as what the score is made of. Fails if a card with reviews gets its own header without the badge, or
// if the badge ignores the not-enough-reviews gate or the opening-night overlay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const { stickyScore } = createRequire(import.meta.url)('../../scripts/lib/live-score/apply.js');

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const live = read('src/components/show-page/LiveScoreOverlay.tsx');
const page = read('src/app/show/[slug]/page.tsx');
const start = live.indexOf('export function LiveCriticScorecardHeader(');
const header = live.slice(start, live.indexOf('\nexport ', start + 1));

test('the header uses the shared badge and drops it when there is no score yet', () => {
  assert.ok(start > 0, 'LiveCriticScorecardHeader missing');
  assert.match(header, /<ScoreBadge score=\{score\}[^>]*size="md"/);
  assert.match(header, /score: number \| null = stickyScore\(staticScore, overlay/, 'same rule as the bar that follows you down');
  assert.ok(header.indexOf('if (score == null)') < header.indexOf('<ScoreBadge'), 'no-score branch must come first');
});

test('both cards that list reviews use the shared header', () => {
  assert.match(page, /<LiveCriticScorecardHeader score=\{showTBD \? null : show\.criticScore\.score\}/);
  assert.doesNotMatch(page, /id="critic-scorecard-heading"/);
  assert.equal((live.match(/id="critic-scorecard-heading"/g) ?? []).length, 1);
  assert.equal((live.match(/<LiveCriticScorecardHeader\b/g) ?? []).length, 1);
});

test('opening night: the overlay score replaces the built one, and "not enough reviews" removes it', () => {
  assert.equal(stickyScore(78, null), 78);
  assert.equal(stickyScore(null, { view: { showTBD: false, score: 84 } }), 84);
  assert.equal(stickyScore(78, { view: { showTBD: true, score: 60 } }), null);
});

test('neither badge on the page re-checks the review count and prints TBD beside a verdict', () => {
  const hero = read('src/components/show-page/ShowHeroRedesign.tsx');
  for (const [name, src] of [['hero', hero], ['card', header]]) {
    const badge = src.match(/<ScoreBadge\b[^>]*>/)?.[0];
    assert.ok(badge, `${name} badge missing`);
    assert.doesNotMatch(badge, /reviewCount=/, name);
  }
});

test('jumping to a section leaves room for both bars at the top (125px on phones), so the score is not half hidden', () => {
  for (const src of [page, live, read('src/components/show-page/ShowPageBelowFold.tsx'), read('src/components/ShowtimesCard.tsx'), read('src/components/show-page/TourScheduleCard.tsx')]) {
    for (const [, n] of src.matchAll(/scroll-mt-(\d+)/g)) assert.ok(Number(n) * 4 >= 128, `scroll-mt-${n} is too small`);
  }
});
