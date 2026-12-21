// BRO-9596: an undated "announced" show whose sourced season window has ended is a
// zombie and must not be listed as upcoming (Bocking, window ended 2026-09-30).
// Runs in the tsx lane (imports TypeScript).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAnnouncedCurrent } from '../../src/config/browse-pages';
import type { ComputedShow } from '../../src/lib/engine';

const base = { status: 'announced', openingDate: null, previewsStartDate: null } as unknown as ComputedShow;
const show = (extra: object) => ({ ...base, ...extra }) as ComputedShow;
test('undated announced show with an ended window is not current', () => {
  assert.equal(isAnnouncedCurrent(show({ announcedRunWindow: { start: '2020-06-01', end: '2020-09-30', sourceUrl: 'https://x.test' } })), false);
});
test('undated announced show with a future window stays current', () => {
  assert.equal(isAnnouncedCurrent(show({ announcedRunWindow: { start: '2099-06-01', end: '2099-09-30', sourceUrl: 'https://x.test' } })), true);
});
test('undated announced show with no window stays current', () => {
  assert.equal(isAnnouncedCurrent(base), true);
});
test('dated show ignores the window', () => {
  assert.equal(isAnnouncedCurrent(show({ openingDate: '2099-01-01', announcedRunWindow: { start: '2020-06-01', end: '2020-09-30', sourceUrl: 'https://x.test' } })), true);
});
