import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import ShowtimesCard from '../../src/components/ShowtimesCard';
import type { ShowSchedule, WeekSchedule } from '../../src/lib/data-types';
import { bookingResolver } from '../../src/lib/showtime-booking';
import { isBookingFeedCurrent } from '../../src/lib/booking-freshness';

const saturday = '2026-12-26';
const utc = '2026-12-24T12:00:00.000Z';
const now = Date.parse(utc);
const link = { platform: 'TodayTix', url: 'https://www.todaytix.com/nyc/shows/42-show' };
const row = {
  todaytixId: 42, showtimes: { [saturday]: { m: 11, e: 19 } },
  byCurtain: { [saturday + 'T11:00']: 11, [saturday + 'T15:00']: 15, [saturday + 'T19:00']: 19 },
};
const file = { curtainVersion: 1, lastUpdated: utc, shows: { sample: row } };
function calendar(m: string | null = '15:00', e: string | null = '19:00', week = '20261221', index = 5): ShowSchedule {
  const days = Array.from({ length: 7 }, () => ({ m: null, e: null })) as WeekSchedule;
  days[index] = { m, e };
  return { weeks: { [week]: days } };
}

test('two matinees and an evening resolve by the displayed clock, with no index sent to the card', () => {
  const resolve = bookingResolver(file);
  assert.deepEqual(resolve('sample', calendar(), link, now), {
    todaytixId: 42, showtimes: { [saturday]: { m: 15, e: 19 } }, importedAt: now,
  });
  assert.equal(resolve('sample', calendar('11:00'), link, now)?.showtimes[saturday].m, 11);
  assert.equal(resolve('sample', calendar('14:00'), link, now)?.showtimes[saturday].m, undefined);
  assert.deepEqual(row.showtimes[saturday], { m: 11, e: 19 });
});

test('an unknown link, product or date never gains a new direct checkout', () => {
  const resolve = bookingResolver(file);
  assert.equal(resolve('sample', calendar(), undefined, now), undefined);
  assert.equal(resolve('other', calendar(), link, now), undefined);
  assert.equal(resolve('sample', undefined, link, now), undefined);
  for (const url of ['invalid', 'http://www.todaytix.com/nyc/shows/42', 'https://other.example/shows/42',
    'https://www.todaytix.com/nyc/shows/420', 'https://www.todaytix.com/nyc/shows/42invalid',
    'https://user@www.todaytix.com/shows/42', 'https://www.todaytix.com:9000/shows/42',
    'https://www.todaytix.com/shows/42/other', 'https://www.todaytix.com/shows/42?showId=84']) {
    assert.equal(resolve('sample', calendar(), { ...link, url }, now), undefined, url);
  }
  assert.equal(resolve('sample', calendar(), { ...link, platform: 'Other' }, now), undefined);
  assert.ok(resolve('sample', calendar(), { ...link, url: 'https://todaytix.com/london/shows/42-test' }, now));
  for (const week of ['20261220', '20261222', '20261321', '20260230', 'invalid']) {
    assert.equal(resolve('sample', calendar('15:00', null, week), link, now), undefined);
  }
});

test('missing or conflicting IDs and malformed schedules fail closed per slot', () => {
  const resolve = (changes: object, sched = calendar('15:00', null)) =>
    bookingResolver({ ...file, shows: { sample: { ...row, ...changes } } })('sample', sched, link, now);
  for (const id of [undefined, null, 0, '11', 1.1, -1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(resolve({ showtimes: { [saturday]: { m: id } } }), undefined);
    assert.equal(resolve({ byCurtain: { [saturday + 'T15:00']: id } }), undefined);
  }
  assert.equal(resolve({ todaytixId: '42' }), undefined);
  assert.equal(resolve({ showtimes: { [saturday]: { e: 19 } } }), undefined);
  assert.equal(resolve({ showtimes: { [saturday]: { m: 11, e: 11 } } }), undefined);
  assert.equal(resolve({ byCurtain: { ...row.byCurtain, '2026-12-27T15:00': 15 } }), undefined);
  assert.equal(resolve({ byCurtain: { ...row.byCurtain, '2026-12-27T15:00': '15' } }), undefined);
  assert.equal(resolve({ byCurtain: undefined }), undefined);
  assert.equal(resolve({ showtimes: undefined }), undefined);
  assert.equal(resolve({}, calendar('15:00', '15:00')), undefined);
  for (const clock of ['3:00 PM', '15:00:00', '25:91', '3:00', '15', '14:59']) {
    assert.equal(resolve({}, calendar(clock, null)), undefined);
  }
});

test('server and mounted cached pages enforce the import age, including exact UTC boundaries', () => {
  const resolve = bookingResolver(file);
  for (const [minutes, ok] of [[-6, false], [-5, true], [0, true], [48 * 60, true], [48 * 60 + 1, false]] as const) {
    const then = now + minutes * 60000;
    assert.equal(!!resolve('sample', calendar(), link, then), ok);
    assert.equal(isBookingFeedCurrent(now, then), ok);
  }
  assert.equal(isBookingFeedCurrent(undefined, now), false);
  assert.equal(isBookingFeedCurrent(now, NaN), false);
  for (const bad of [NaN, Infinity, -Infinity, String(now) as unknown as number]) {
    assert.equal(resolve('sample', calendar(), link, bad), undefined);
    assert.equal(isBookingFeedCurrent(now, bad), false);
  }
  for (const lastUpdated of ['2026-12-24', '2026-12-24T12:00:00.000', '2026-12-24T12:00:00+00:00', 'bad']) {
    assert.equal(bookingResolver({ ...file, lastUpdated })('sample', calendar(), link, now), undefined);
  }
  for (const curtainVersion of [undefined, 0, 2]) {
    assert.equal(bookingResolver({ ...file, curtainVersion })('sample', calendar(), link, now), undefined);
  }
});

test('local performance dates are independent of viewer timezone and how far ahead the booking is', () => {
  for (const [monday, index, date] of [
    ['20270308', 6, '2027-03-14'], ['20270322', 6, '2027-03-28'], ['20271025', 6, '2027-10-31'],
    ['20271101', 6, '2027-11-07'], ['20261228', 4, '2027-01-01'], ['20280228', 1, '2028-02-29'],
  ] as const) {
    const listing = { todaytixId: 42, showtimes: { [date]: { m: 7, e: 8 } },
      byCurtain: { [date + 'T00:00']: 7, [date + 'T23:30']: 8 } };
    const resolve = bookingResolver({ ...file, shows: { sample: listing } });
    assert.deepEqual(resolve('sample', calendar('00:00', '23:30', monday, index), link, now)?.showtimes, listing.showtimes);
  }
});

test('cached cards hydrate with matching links, then drop expired IDs while preserving seller tracking', async t => {
  const { JSDOM } = createRequire(import.meta.url)('jsdom');
  const dom = new JSDOM('<div id="card"></div>');
  const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => old ? void Object.defineProperty(globalThis, key, old) : void Reflect.deleteProperty(globalThis, key));
  }
  t.after(() => dom.window.close());
  dom.window.posthog = { get_distinct_id: () => 'fixture' };
  createRequire(import.meta.url)('../../src/lib/affiliate-arm').installAffiliateArming(document);
  const holder = document.getElementById('card')!;
  const schedule = { weeks: { ...calendar().weeks, ...calendar('14:00', null, '20261228').weeks } };
  const match = bookingResolver(file)('sample', schedule, link, now);
  const slot = (label: string) => {
    const anchor = Array.from(holder.querySelectorAll('a')).find(a => a.textContent === label);
    assert.ok(anchor);
    return anchor;
  };
  // Raw HTML is a plain TodayTix link. The production listener arms tracking at click time.
  const click = async (label: string, destination: string) => {
    const anchor = slot(label);
    anchor.addEventListener('click', e => e.preventDefault(), { once: true });
    await act(async () => { anchor.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })); });
    const tracked = new URL(anchor.href);
    assert.equal(tracked.hostname, 'todaytix.pxf.io');
    assert.equal(tracked.searchParams.get('subId1'), 'fixture');
    assert.equal(tracked.searchParams.get('u'), destination);
  };
  const atLimit = now + 48 * 3600000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: atLimit });
  const changeWeek = async (label: 'Next week' | 'Previous week') => {
    await act(async () => { holder.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click(); });
  };
  for (const scenario of ['already stale', 'expiry', 'pageshow', 'visibilitychange', 'week', 'new feed']) {
    t.mock.timers.setTime(scenario === 'already stale' ? atLimit + 1 : atLimit);
    const props = { schedule, currentMonday: '20261221', showStatus: 'open' as const,
      showName: 'Sample', showId: 'sample', ticketLinks: [link], todaytixShowtimes: match };
    const card = createElement(ShowtimesCard, props);
    holder.innerHTML = renderToString(card);
    const exact = slot('3:00 PM').href;
    assert.equal(new URL(exact).hostname, 'www.todaytix.com');
    assert.equal(new URL(exact).searchParams.get('showtimeId'), '15');
    const errors: unknown[] = [];
    let root: ReturnType<typeof hydrateRoot> | undefined;
    try {
      await act(async () => { root = hydrateRoot(holder, card, { onRecoverableError: e => errors.push(e) }); });
      assert.deepEqual(errors, []);
      // Confirm the unarmed link first. A later week can reuse a clicked fallback.
      const target = scenario === 'already stale' ? link.url : exact;
      assert.equal(slot('3:00 PM').href, target);
      await click('3:00 PM', target);
      if (scenario === 'pageshow' || scenario === 'visibilitychange') {
        // A background tab resumes after expiry without running its scheduled timer.
        t.mock.timers.setTime(atLimit + 3600000);
        await act(async () => {
          const host = scenario === 'pageshow' ? dom.window : document;
          host.dispatchEvent(new dom.window.Event(scenario));
        });
      } else if (scenario === 'new feed') {
        // Same card, replacement listing. Two rapid wake events must use the new expiry.
        assert.ok(match);
        const updated = createElement(ShowtimesCard, { ...props, todaytixShowtimes: { ...match, importedAt: now + 1000 } });
        await act(async () => { root!.render(updated); });
        await act(async () => {
          dom.window.dispatchEvent(new dom.window.Event('pageshow'));
          document.dispatchEvent(new dom.window.Event('visibilitychange'));
          t.mock.timers.tick(1000);
        });
        await click('3:00 PM', exact);
        await act(async () => { t.mock.timers.tick(1); });
      } else if (scenario === 'expiry' || scenario === 'week') {
        if (scenario === 'week') await changeWeek('Next week');
        await act(async () => { t.mock.timers.tick(1); });
        if (scenario === 'week') await changeWeek('Previous week');
      }
      await click('3:00 PM', link.url);
      await changeWeek('Next week');
      await click('2:00 PM', link.url);
      await changeWeek('Previous week');
      await click('3:00 PM', link.url);
      assert.deepEqual(errors, []);
    } finally {
      await act(async () => { root?.unmount(); });
    }
  }
});
