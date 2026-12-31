// Owner 2026-12-31 (BRO-10431): the Critic Scorecard card carries the show's critic score at its top right, so the
// reviews read as what the score is made of. Fails if a card with reviews gets its own header without the badge, or
// if the badge ignores the not-enough-reviews gate or the opening-night overlay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const live = read('src/components/show-page/LiveScoreOverlay.tsx');
const page = read('src/app/show/[slug]/page.tsx');
const start = live.indexOf('export function LiveCriticScorecardHeader(');
const header = live.slice(start, live.indexOf('\nexport ', start + 1));

test('the header uses the shared badge and drops it when there is no score yet', () => {
  assert.ok(start > 0, 'LiveCriticScorecardHeader missing');
  assert.match(header, /<ScoreBadge score=\{score\}[^>]*size="md"/);
  assert.match(header, /overlay\.view\.showTBD \? null : overlay\.view\.score/);
  assert.ok(header.indexOf('if (score == null)') < header.indexOf('<ScoreBadge'), 'no-score branch must come first');
});

test('both cards that list reviews use the shared header', () => {
  assert.match(page, /<LiveCriticScorecardHeader score=\{showTBD \? null : show\.criticScore\.score\}/);
  assert.doesNotMatch(page, /id="critic-scorecard-heading"/);
  assert.equal((live.match(/id="critic-scorecard-heading"/g) ?? []).length, 1);
  assert.equal((live.match(/<LiveCriticScorecardHeader\b/g) ?? []).length, 1);
});
