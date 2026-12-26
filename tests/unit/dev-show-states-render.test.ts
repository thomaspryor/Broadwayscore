// LIVE-DATA-LANE: reads data/shows.json and data/audience-buzz.json (untracked core data) through the static imports of compute-one-show and data-audience; the assertions use made-up shows only. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
/**
 * BRO-9787: every made-up "unusual state" show computes through the build's
 * own computeOneShow and lands in the situation its label promises, so the
 * /dev/show-states page keeps testing what it says it tests.
 *
 * Run: npx tsx --test tests/unit/dev-show-states-render.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEV_SHOW_STATES, DEV_STATE_SLUG_PREFIX, findDevShowState } from '../../src/lib/dev-show-states/states';
import { devStateRender } from '../../src/lib/dev-show-states/render';
import { computeShowTBD } from '../../src/lib/show-score-tbd';

const NOW = Date.parse('2026-12-22T15:00:00Z');
const render = (id: string) => {
  const r = devStateRender(`${DEV_STATE_SLUG_PREFIX}${id}`, NOW);
  assert.ok(r, `${id} renders`);
  return r!;
};

test('about 8 states, unique ids, each with a label, a reason and things to look for', () => {
  assert.ok(DEV_SHOW_STATES.length >= 8, `${DEV_SHOW_STATES.length} states`);
  assert.equal(new Set(DEV_SHOW_STATES.map(s => s.id)).size, DEV_SHOW_STATES.length);
  for (const s of DEV_SHOW_STATES) {
    assert.ok(s.label && s.why && s.lookFor.length, s.id);
    assert.equal(findDevShowState(`${DEV_STATE_SLUG_PREFIX}${s.id}`), s);
  }
  assert.equal(findDevShowState('dev-state-nope'), undefined);
  assert.equal(findDevShowState('hamilton'), undefined);
});

test('every state computes a show whose slug matches its URL', () => {
  for (const s of DEV_SHOW_STATES) {
    const { show } = render(s.id);
    assert.equal(show.slug, `${DEV_STATE_SLUG_PREFIX}${s.id}`);
    assert.equal(show.category, 'broadway', s.id);
  }
});

test('states land in the situation their label promises', () => {
  assert.equal(render('announced-bare').show.status, 'announced');
  assert.equal(render('announced-bare').show.openingDate, null);
  assert.equal(render('previews-no-reviews').show.status, 'previews');
  assert.equal(render('previews-no-reviews').show.criticScore?.reviewCount ?? 0, 0);
  assert.ok(computeShowTBD(render('opening-night-two-reviews').show), 'two reviews stay below the score minimum');
  const split = render('split-verdict');
  assert.ok(!computeShowTBD(split.show), 'split verdict has a score');
  assert.ok(split.audienceBuzz?.combinedScore && split.audienceBuzz.combinedScore >= 90, 'audience loves it');
  assert.ok(split.show.criticScore!.score < 75, `critics are split (${split.show.criticScore!.score})`);
  assert.ok(render('broken-ticket-link').show.ticketLinks?.some(t => !/^https?:\/\//.test(t.url)), 'has a broken ticket link');
  assert.equal(render('just-closed').show.status, 'closed');
  assert.equal(render('just-closed').show.closingDate, '2026-12-21');
  assert.equal(render('closing-this-week').show.closingDate, '2026-12-26');
  assert.ok(render('unanimous-pans').show.criticScore!.score < 40);
});
