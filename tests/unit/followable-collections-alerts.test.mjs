// BRO-9678: exercise the site-side membership-to-event contract. Delivery and
// review-mode filtering belong to the separate app sender, not this repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildFollowMembership, membershipPairs, planFollowEvents, isFollowKey, BASELINE_SHOW } = require('../../scripts/lib/follow-membership.js');

const now = Date.parse('2026-12-26T12:00:00Z');
const input = {
  feedShows: [{ id: 'new-show-2027', t: 'New Show', st: 'upcoming', tg: ['nyt-pick'] }],
  theaters: [{ slug: 'b-palace', title: 'Palace', rows: [['new-show-2027']] }],
  people: { 'jane-star': { n: 'Jane Star', c: [{ i: 'new-show-2027', k: 'o' }] } },
};

test('followable identifiers join fresh memberships to events without replaying them', () => {
  const membership = { ...buildFollowMembership(input), honors: { 'new-show-2027': { nyt: '2026-12-20', own: 1 } } };
  const keys = ['tag:nyt-pick', 'theater:b-palace', 'person:jane-star'];
  for (const key of keys) assert.equal(isFollowKey(key), true, key);
  const first = planFollowEvents({ existingPairs: [], membership, now });
  assert.equal(first.alerting, 0);
  assert.ok(first.rows.every(row => row.seeded));

  const existingPairs = new Set([`site|${BASELINE_SHOW}`]);
  const plan = planFollowEvents({ existingPairs, membership, now });
  for (const key of keys) {
    const event = plan.rows.find(row => row.key === key);
    assert.equal(event?.show_id, 'new-show-2027', key);
    assert.equal(event?.seeded, false, key);
  }
  const recorded = new Set([...existingPairs, ...membershipPairs(membership).map(p => `${p.key}|${p.showId}`)]);
  const repeat = planFollowEvents({ existingPairs: recorded, membership, now });
  assert.equal(repeat.alerting, 0);
});

test('old memberships are recorded without triggering an alert', () => {
  const membership = buildFollowMembership({ ...input, feedShows: [{ ...input.feedShows[0], st: 'open', od: '2025-01-01' }] });
  const plan = planFollowEvents({ existingPairs: [`site|${BASELINE_SHOW}`], membership, now });
  for (const key of ['tag:nyt-pick', 'theater:b-palace', 'person:jane-star']) {
    assert.equal(plan.rows.find(row => row.key === key)?.seeded, true, key);
  }
  assert.equal(plan.alerting, 0);
});
