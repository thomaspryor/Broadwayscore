import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { utcShiftedDatelineDay, extractPublishDateDetailed } = createRequire(import.meta.url)('./html-publish-date.js');
const URL1 = 'https://www.columbiaspectator.com/arts-and-culture/review-x/';
const Z = '<script>{"first_publish_date":"2026-12-10T02:16:17.322Z"}</script>';
test('UTC dateline with a matching Z stamp converts to the New York day', () => {
  assert.equal(utcShiftedDatelineDay('2026-12-10', 'December 10, 2026 at 2:16 AM', Z, URL1), '2026-12-09');
});
test('no matching Z stamp, or a daytime UTC instant, is untouched (never reads the URL)', () => {
  assert.equal(utcShiftedDatelineDay('2026-12-10', 'December 10, 2026 at 2:16 AM', '<p>none</p>', URL1), null);
  assert.equal(utcShiftedDatelineDay('2026-12-10', 'December 10, 2026 at 2:16 AM', Z, 'https://x.com/2026/12/09/a/'), '2026-12-09');
  const noon = '{"d":"2026-12-10T15:16:17Z"}';
  assert.equal(utcShiftedDatelineDay('2026-12-10', 'December 10, 2026 at 3:16 PM', noon, URL1), null);
  assert.equal(utcShiftedDatelineDay('2026-12-10', 'December 10, 2026 at 12:05 AM', '{"d":"2026-12-10T00:05:00Z"}', URL1), '2026-12-09');
});
test('a permalink day alone never shifts a dateline', () => {
  assert.equal(utcShiftedDatelineDay('2026-12-10', 'December 10, 2026 at 2:16 AM', '<p>x</p>', 'https://x.com/2026/12/09/a/'), null);
});
test('extractor returns the local day for the Arc dateline page', () => {
  const html = '<html><body><h1>Review</h1><p>' + 'x'.repeat(200) + '</p><div>December 10, 2026 at 2:16 AM</div>' + Z + '</body></html>';
  assert.deepEqual(extractPublishDateDetailed(html, URL1), { date: '2026-12-09', method: 'html-dateline-utc-shift' });
});
