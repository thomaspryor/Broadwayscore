// BRO-9596: an undated "announced" show whose sourced season window has ended is a
// zombie and must not be listed as upcoming (Bocking, window ended 2026-09-30).
// Runs through tsx so it loads the real isAnnouncedCurrent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAnnouncedCurrent } from '../../src/config/browse-pages.ts';

const base = { status: 'announced', openingDate: null, previewsStartDate: null };
test('undated announced show with an ended window is not current', () => {
  assert.equal(isAnnouncedCurrent({ ...base, announcedRunWindow: { start: '2020-06-01', end: '2020-09-30', sourceUrl: 'https://x.test' } }), false);
});
test('undated announced show with a future window stays current', () => {
  assert.equal(isAnnouncedCurrent({ ...base, announcedRunWindow: { start: '2099-06-01', end: '2099-09-30', sourceUrl: 'https://x.test' } }), true);
});
test('undated announced show with no window stays current', () => {
  assert.equal(isAnnouncedCurrent({ ...base }), true);
});
test('dated show ignores the window', () => {
  assert.equal(isAnnouncedCurrent({ ...base, openingDate: '2099-01-01', announcedRunWindow: { start: '2020-06-01', end: '2020-09-30', sourceUrl: 'https://x.test' } }), true);
});
