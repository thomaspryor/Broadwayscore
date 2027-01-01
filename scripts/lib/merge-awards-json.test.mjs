import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeAwardsJson } from './merge-awards-json.js';

test('mergeAwardsJson: unions remote-only slugs', () => {
  const ours = { shows: { a: { tony: { wins: ['Best Actor'] } } } };
  const remote = { shows: { a: { tony: { wins: ['Best Actor'] } }, b: { olivier: { wins: ['Best Show'] } } } };
  const { merged, stats } = mergeAwardsJson(ours, remote);
  assert.deepEqual(Object.keys(merged.shows).sort(), ['a', 'b']);
  assert.equal(stats.added, 1);
});

test('mergeAwardsJson: deep-unions ceremony keys on a shared slug', () => {
  const ours = { shows: { a: { tony: { wins: ['Best Actor'] } } } };
  const remote = { shows: { a: { olivier: { wins: ['Best Show'] } } } };
  const { merged, stats } = mergeAwardsJson(ours, remote);
  assert.deepEqual(Object.keys(merged.shows.a).sort(), ['olivier', 'tony']);
  assert.equal(stats.ceremoniesAdded, 1);
});

test('mergeAwardsJson: ours wins on a shared ceremony key', () => {
  const ours = { shows: { a: { tony: { wins: ['Ours'] } } } };
  const remote = { shows: { a: { tony: { wins: ['Remote'] } } } };
  const { merged } = mergeAwardsJson(ours, remote);
  assert.deepEqual(merged.shows.a.tony.wins, ['Ours']);
});

test('mergeAwardsJson: keeps a local-only slug untouched', () => {
  const ours = { shows: { a: { tony: {} } } };
  const remote = { shows: {} };
  const { merged, stats } = mergeAwardsJson(ours, remote);
  assert.ok(merged.shows.a);
  assert.equal(stats.kept, 1);
});

test('mergeAwardsJson: handles missing shows key on either side', () => {
  const { merged } = mergeAwardsJson(undefined, { shows: { a: { tony: {} } } });
  assert.ok(merged.shows.a);
  const { merged: merged2 } = mergeAwardsJson({ shows: { a: { tony: {} } } }, undefined);
  assert.ok(merged2.shows.a);
});

test('mergeAwardsJson: _meta.lastUpdated picks the newer timestamp', () => {
  const ours = { shows: {}, _meta: { lastUpdated: '2026-01-01T00:00:00.000Z' } };
  const remote = { shows: {}, _meta: { lastUpdated: '2026-06-01T00:00:00.000Z' } };
  const { merged } = mergeAwardsJson(ours, remote);
  assert.equal(merged._meta.lastUpdated, '2026-06-01T00:00:00.000Z');
});

test('mergeAwardsJson: an honor we removed stays removed, a concurrent addition survives (BRO-10106)', () => {
  const base = { shows: { a: { tony: { wins: [] }, lortel: { wins: ['X'] } }, gone: { oba: { wins: ['Y'] } } } };
  const ours = { shows: { a: { tony: { wins: [] } } } };
  const remote = { shows: { ...structuredClone(base.shows), a: { ...base.shows.a, olivier: { wins: ['Z'] } }, fresh: { tony: {} } } };
  const { merged, stats } = mergeAwardsJson(ours, remote, base);
  assert.deepEqual(Object.keys(merged.shows.a).sort(), ['olivier', 'tony']);
  assert.ok(!('gone' in merged.shows) && 'fresh' in merged.shows);
  assert.equal(stats.deletesHonored, 2);
  // Remote changed the honor since the base: keep the edit.
  remote.shows.a.lortel = { wins: ['X', 'W'] };
  assert.ok('lortel' in mergeAwardsJson(ours, remote, base).merged.shows.a);
});

test('mergeAwardsJson: a correction only remote made is not undone by our old copy (BRO-10106)', () => {
  const at = (tony, olivier) => ({ shows: { a: { tony: { wins: [tony] }, olivier: { wins: [olivier] } } } });
  const { merged } = mergeAwardsJson(at('old', 'ours'), at('corrected', 'old'), at('old', 'old'));
  assert.deepEqual(merged, at('corrected', 'ours'));
});

test('mergeAwardsJson: the rules stamp of a refresh survives the older private copy (BRO-10430)', () => {
  const at = (awardRules, lastUpdated) => ({ shows: {}, _meta: { ...(awardRules && { awardRules }), lastUpdated } });
  assert.equal(mergeAwardsJson(at(4, '2027-01-01'), at(2, '2026-12-28')).merged._meta.awardRules, 4);
  assert.equal(mergeAwardsJson(at(2, '2027-01-02'), at(4, '2027-01-01')).merged._meta.awardRules, 4);
  assert.ok(!('awardRules' in mergeAwardsJson(at(0, '2027-01-02'), at(0, '2027-01-01')).merged._meta));
});
