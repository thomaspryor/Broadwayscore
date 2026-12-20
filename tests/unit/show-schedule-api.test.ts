import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GET } from '../../src/app/api/show-schedule/[showId]/route';
import schedules from '../../data/show-schedules.json';

test('schedule endpoint returns only the requested real show and handles missing IDs', async () => {
  const ids = Object.keys(schedules.shows).slice(0, 3);
  assert.equal(ids.length, 3);
  for (const showId of ids) {
    const response = await GET(new Request('http://localhost'), { params: Promise.resolve({ showId }) });
    const body = await response.json();
    assert.deepEqual(body.schedule, (schedules.shows as Record<string, unknown>)[showId]);
    assert.equal(body.currentMonday, schedules.currentMonday);
    assert.deepEqual(Object.keys(body).sort(), ['currentMonday', 'schedule']);
  }
  const missing = await GET(new Request('http://localhost'), { params: Promise.resolve({ showId: 'no-such-show' }) });
  assert.equal((await missing.json()).schedule, null);
});
