import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findDeadTodayTixId } = require('../../scripts/lib/todaytix-stale-id');

const show = { id: 'wild-rose', title: 'Wild Rose', todaytixId: 46615, todaytixUrl: 'https://www.todaytix.com/nyc/shows/46615-wild-rose', ticketLinks: [{ platform: 'TodayTix', url: 'https://www.todaytix.com/nyc/shows/48493-wild-rose' }] };
test('flags a dead stored listing only when the alternate works', async () => {
  const check = async url => ({ status: url === show.todaytixUrl ? 404 : 200, ok: url !== show.todaytixUrl });
  assert.deepEqual(await findDeadTodayTixId(show, check), { showId: show.id, title: show.title, storedId: 46615, storedUrl: show.todaytixUrl, ticketUrl: show.ticketLinks[0].url });
  assert.equal(await findDeadTodayTixId(show, async () => ({ status: 404, ok: false })), null);
  assert.equal(await findDeadTodayTixId(show, async () => ({ status: 403, ok: false })), null);
  assert.equal(await findDeadTodayTixId(show, async () => ({ status: 200, ok: true })), null);
});
test('skips matching, untrusted, missing and non-TodayTix links', async () => {
  let calls = 0;
  const check = async () => { calls++; return { status: 404 }; };
  for (const ticketLinks of [[{ platform: 'TodayTix', url: show.todaytixUrl }], [{ platform: 'TodayTix', url: 'https://evil.example/nyc/shows/48493' }], [{ platform: 'Other', url: show.ticketLinks[0].url }], []]) {
    assert.equal(await findDeadTodayTixId({ ...show, ticketLinks }, check), null);
  }
  assert.equal(await findDeadTodayTixId({ ...show, todaytixUrl: null }, check), null);
  assert.equal(calls, 0);
});
