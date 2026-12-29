import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GET } from '../../src/app/api/show-schedule/[showId]/route';
import { getShowSchedule, getShowShowtimeIds } from '../../src/lib/data-showtimes';
import { loadShowSchedule } from '../../src/lib/use-show-schedule';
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

const get = (showId: string) => GET(new Request('http://localhost'), { params: Promise.resolve({ showId }) });

test('ids naming Object internals never return junk', async () => {
  for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.equal(getShowSchedule(id), undefined, id);
    assert.equal(getShowShowtimeIds(id), undefined, id);
  }
  // "constructor" is a well-formed id, so it is an unknown show rather than a bad request.
  const res = await get('constructor');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).schedule, null);
});

test('malformed show ids get a 400 that is not cached', async () => {
  for (const id of ['', '__proto__', '../secrets', 'Hamilton 2015', 'a'.repeat(201)]) {
    const res = await get(id);
    assert.equal(res.status, 400, JSON.stringify(id));
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
});

test('every real show id passes validation', async () => {
  for (const id of Object.keys(schedules.shows)) assert.equal((await get(id)).status, 200, id);
});

test('diary-only ids (mixed-case suffix) are unknown shows, not bad requests', async () => {
  const res = await get('newsies-us-regional-mz1WVaw6Oz');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).schedule, null);
});

test('loadShowSchedule: an unknown show is an answer, every failure is null', async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const reply = (body: unknown, status = 200) => { globalThis.fetch = (async () => Response.json(body, { status })) as typeof fetch; };

  reply({ schedule: null, currentMonday: '20261221' });
  assert.deepEqual(await loadShowSchedule('x'), { schedule: null, currentMonday: '20261221' });
  reply({ error: 'boom' }, 500);
  assert.equal(await loadShowSchedule('x'), null);
  for (const partial of [{ unexpected: true }, { currentMonday: '20261221' }, { schedule: {}, currentMonday: '20261221' }]) {
    reply(partial);
    assert.equal(await loadShowSchedule('x'), null, JSON.stringify(partial));
  }
  globalThis.fetch = (async () => { throw new TypeError('offline'); }) as typeof fetch;
  assert.equal(await loadShowSchedule('x'), null);
  // A request that never answers is given up on, not waited for.
  globalThis.fetch = ((_u: unknown, init: RequestInit) => new Promise((_, reject) => {
    init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  })) as typeof fetch;
  assert.equal(await loadShowSchedule('x', new AbortController(), 20), null);
});

test('times from a ticket seller say so, times from the Broadway schedule source do not (BRO-10206)', () => {
  const supplements: Record<string, unknown> = (schedules as { supplements?: Record<string, unknown> }).supplements ?? {};
  for (const id of Object.keys(schedules.shows)) {
    assert.equal(getShowSchedule(id)?.fromSeller, Object.hasOwn(supplements, id) ? true : undefined, id);
  }
});
