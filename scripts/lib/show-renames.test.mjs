import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { oldShowIds, loadOldShowIds, oldIdsFromAliases, mergeOldIds } = require('./show-renames.js');
const { planFollowEvents, BASELINE_SHOW } = require('./follow-membership.js');
const { planCriticEvents, CRITIC_MARKER } = require('./follow-critics.js');
const { planShowEvents, MIN_SHOWS } = require('./show-change-diff.js');

// Dec 27 2026: this id was renamed; every alert on it had already been recorded.
const OLD = 'degenerates-dec-jan-off-broadway-2026';
const NEW = 'degenerates-return-off-broadway-2026';
const NOW = Date.parse('2026-12-28T12:00:00Z');
const oldIds = new Map([[NEW, [OLD]]]);

test('oldShowIds: old ids resolve through the slug; shared, live and non-show addresses are left out', () => {
  const feed = [{ id: NEW, s: 'degenerates-return-off-broadway' }, { id: 'cats-2016', s: 'cats' }, { id: 'a-2025', s: 'twin' }, { id: 'b-2026', s: 'twin' }];
  const map = oldShowIds({
    [OLD]: 'degenerates-return-off-broadway',
    'cats-1982': '~cats',
    'cats-2016': 'cats',
    'critic:old-name': 'cats',
    'twin-2024': 'twin',
    'gone-2020': 'nowhere',
  }, feed);
  assert.deepEqual([...map], [[NEW, [OLD]]]);
});

test('oldIdsFromAliases + mergeOldIds: aliases that were ids, joined with the redirect map', () => {
  const fromSite = oldIdsFromAliases([{ id: NEW, aliases: [OLD, 'degenerates-return'] }, { id: 'a-2026', aliases: ['b-2026'] }, { id: 'b-2026' }]);
  assert.deepEqual(fromSite, { [NEW]: [OLD] });
  assert.deepEqual([...mergeOldIds(new Map([[NEW, [OLD]], ['c-2026', ['c-2025']]]), fromSite)], [[NEW, [OLD]], ['c-2026', ['c-2025']]]);
  assert.deepEqual([...mergeOldIds(oldIds, undefined)], [...oldIds]);
});

test('loadOldShowIds: the committed files resolve the real rename, and a broken file throws', () => {
  assert.ok(loadOldShowIds().size > 100);
  assert.throws(() => loadOldShowIds({ redirectsFile: '/nonexistent.json' }));
});

test('a renamed show is not a new pick, theater show, performer credit or new Broadway show', () => {
  const existingPairs = new Set([
    `site|${BASELINE_SHOW}`, `site|${BASELINE_SHOW}:tag:new-broadway`, `site|${OLD}`,
    ...['tag:nyt-pick', 'theater:ob-x', 'person:jo'].map(k => `${k}|${OLD}`),
  ]);
  const membership = {
    honors: { [NEW]: { nyt: '2026-12-26', own: 20 } },
    labels: {},
    shows: { [NEW]: { t: 'Degenerates', st: 'previews', d: '2027-01-10' } },
    members: { site: [NEW], 'tag:nyt-pick': [NEW], 'tag:new-broadway': [NEW], 'theater:ob-x': [NEW], 'person:jo': [[NEW, 'o']], 'person:al': [[NEW, 'o']] },
  };
  const news = plan => plan.rows.filter(r => !r.seeded).map(r => r.key);
  // Real news about the same show still gets through: a performer never recorded before.
  assert.deepEqual(news(planFollowEvents({ existingPairs, membership, oldIds, now: NOW })), ['person:al']);
  // The new id is recorded, so later runs do not depend on the rename map.
  assert.equal(planFollowEvents({ existingPairs, membership, oldIds, now: NOW }).rows.length, 6);
});

test('a corrected year with no redirect is a rename for every kind of follow', () => {
  const existingPairs = new Set([`site|${BASELINE_SHOW}`, 'site|play-2026', 'person:jo|play-2026']);
  const membership = { labels: {}, shows: { 'play-2027': { t: 'Play', st: 'announced' } }, members: { site: ['play-2027'], 'person:jo': [['play-2027', 'o']] } };
  assert.equal(planFollowEvents({ existingPairs, membership, now: NOW }).alerting, 0);
});

test('a critic review recorded under the old id does not alert again', () => {
  const reviews = [['cis', 'Cis', NEW, 'Degenerates', '2026-12-24', 76, 1], ['new', 'New', NEW, 'Degenerates', '2026-12-24', 80, 1]];
  const plan = planCriticEvents({ existingPairs: new Set([`site|${CRITIC_MARKER}`, `critic:cis|${OLD}`]), reviews, oldIds, now: NOW });
  assert.deepEqual(plan.rows.map(r => [r.key, r.seeded]), [['critic:cis', true], ['critic:new', false]]);
});

test('a closing date recorded under the old id is not announced again; a changed one is a move', () => {
  const filler = Array.from({ length: MIN_SHOWS }, (_, i) => ({ id: `s${i}`, status: 'open' }));
  const run = closingDate => planShowEvents({
    shows: [...filler, { id: NEW, status: 'open', category: 'off-broadway', closingDate }],
    existing: [{ show_id: OLD, type: 'closing-announced', value: '2027-01-24' }],
    oldIds,
  }).events;
  assert.deepEqual(run('2027-01-24').map(e => [e.show_id, e.seeded]), [[NEW, true]]);
  assert.deepEqual(run('2027-02-07').map(e => [e.type, e.seeded]), [['closing-moved', false]]);
});
