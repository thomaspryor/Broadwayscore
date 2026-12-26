import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickAudienceSnapshot } from './audience-snapshot-pick.mjs';

test('newest snapshot on or before weekStart wins, across seasons', () => {
  const files = ['2025-26-2026-05-19.json', '2026-27-2026-06-23.json', '2026-27-2026-06-30.json', '2026-27-2026-07-07.json'];
  assert.equal(pickAudienceSnapshot(files, '2026-07-06'), '2026-27-2026-06-30.json');
});

test('a baseline months older than the issue week is refused (2026-11-23 Heated Rivalry case)', () => {
  const files = ['2026-27-2026-06-23.json', '2026-27-2026-06-30.json'];
  assert.equal(pickAudienceSnapshot(files, '2026-11-23'), null);
});

test('baseline files and undated names are ignored; none at all is null', () => {
  assert.equal(pickAudienceSnapshot(['2026-27-baseline.json', 'notes.json'], '2026-11-23'), null);
  assert.equal(pickAudienceSnapshot([], '2026-11-23'), null);
  assert.equal(pickAudienceSnapshot(['2026-27-2026-11-17.json'], '2026-11-23'), '2026-27-2026-11-17.json');
});

test('private history files (no season prefix) are picked too', () => {
  assert.equal(pickAudienceSnapshot(['2026-11-16.json', '2026-11-23.json', '2026-11-30.json'], '2026-11-23'), '2026-11-23.json');
  assert.equal(pickAudienceSnapshot(['2026-11-02.json'], '2026-11-23'), null, 'three weeks old is stale');
});
