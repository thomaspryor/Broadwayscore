import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { utcShiftedDatelineDay, extractPublishDateDetailed } = createRequire(import.meta.url)('./html-publish-date.js');
const URL1 = 'https://www.columbiaspectator.com/arts-and-culture/2026/12/09/review-x/';
test('early-morning UTC dateline one day after the permalink keeps the permalink day', () => {
  assert.equal(utcShiftedDatelineDay('2026-12-10', 'December 10, 2026 at 2:16 AM', URL1), '2026-12-09');
});
test('evening or same-day datelines are untouched', () => {
  assert.equal(utcShiftedDatelineDay('2026-12-10', 'December 10, 2026 at 9:16 PM', URL1), null);
  assert.equal(utcShiftedDatelineDay('2026-12-10', 'December 10, 2026 at 4:16 AM', URL1), null);
  assert.equal(utcShiftedDatelineDay('2026-12-10', 'December 10, 2026 at 2:16 AM', 'https://x.com/2026/02/31/a/'), null);
  assert.equal(utcShiftedDatelineDay('2026-12-09', 'December 9, 2026 at 2:16 AM', URL1), null);
  assert.equal(utcShiftedDatelineDay('2026-12-10', 'December 10, 2026 at 2:16 AM', 'https://x.com/no-date/'), null);
});
test('extractor returns the permalink day for the Arc dateline page', () => {
  const html = '<html><body><h1>Review</h1><p>' + 'x'.repeat(200) + '</p><div>December 10, 2026 at 2:16 AM</div></body></html>';
  assert.deepEqual(extractPublishDateDetailed(html, URL1), { date: '2026-12-09', method: 'html-dateline-utc-shift' });
});
