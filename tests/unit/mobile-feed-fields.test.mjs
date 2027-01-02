// BRO-9111: app-feed fields the new app reads (sh.ws, lr.*.ty, aw.oth
// ceremonies, tl[].pf). Requires the real builders in scripts/lib/mobile-feed-fields.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const f = require('../../scripts/lib/mobile-feed-fields.js');
const { getClosingExtensionCount, closingPrefix } = require('../../src/lib/closing-extensions.js');

// BRO-10460 / RULE21: the feed must carry the site's effective count, not
// the raw history length (final and cut-short extensions still say Closes).
test('closing fields preserve website wording through the compact app feed', () => {
  const event = { from: '2027-01-24', to: '2027-02-28', announcedAt: '2026-12-01', source: 'press' };
  const cases = [
    [{ closingDate: event.to }, 0],
    [{ closingDate: event.to, closingExtensions: [] }, 0],
    [{ closingDate: event.to, closingExtensions: [event] }, 1],
    [{ closingDate: event.to, closingExtensionCount: 13 }, 13],
    [{ closingDate: event.to, closingExtensions: [event], closingExtensionCount: 2 }, 2],
    [{ closingDate: event.to, closingExtensions: [{ ...event, isFinal: true }], closingExtensionCount: 2 }, 0],
    [{ closingDate: '2027-01-10', closingExtensions: [event], closingExtensionCount: 2 }, 0],
    [{ closingDate: event.to, closingExtensions: [{ ...event, isFinal: true, source: null }] }, 1],
    [{ closingDate: '2027-03-14', closingExtensions: [{ ...event, isFinal: true }] }, 1],
  ];
  for (const [show, count] of cases) {
    const before = structuredClone(show);
    const fields = JSON.parse(JSON.stringify(f.mobileClosingFields(show)));
    assert.deepEqual(fields, count ? { closingExtensionCount: count } : {});
    assert.equal(getClosingExtensionCount(fields), getClosingExtensionCount(show));
    assert.equal(closingPrefix(getClosingExtensionCount(fields)), count ? 'Extended through' : 'Closes');
    assert.deepEqual(show, before, 'serialization must not alter the show or its history');
  }
});

test('mobile index writer includes the closing fields for every show', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../../scripts/generate-mobile-data.js', import.meta.url), 'utf8');
  assert.ok(/Object\.assign\(entry, mobileClosingFields\(show\)\)/.test(source), 'index writer must serialize closing fields');
});

const day = (m, e) => ({ m, e });
const week = (e) => Array.from({ length: 7 }, () => day(null, e));
const sched = {
  weeks: {
    '20261130': week('19:00'),
    '20261207': week('19:30'),
    '20261214': week('20:00'),
    '20261221': week('20:30'),
    '20261228': week('18:00'),
    '20270104': week('17:00'),
  },
};

test('showtimes open on the current Monday and carry at most four weeks ahead', () => {
  const sh = f.mobileShowtimes(sched, '20261207');
  assert.equal(sh.wk, '20261207');
  assert.deepEqual(sh.days, sched.weeks['20261207']);
  assert.deepEqual(Object.keys(sh.ws), ['20261207', '20261214', '20261221', '20261228']);
  assert.equal(Object.keys(sh.ws).length, f.SHOWTIMES_MAX_WEEKS);
  // Past weeks are never sent.
  assert.equal(sh.ws['20261130'], undefined);
});

test('showtimes fall forward to the next stored week, else the latest', () => {
  assert.equal(f.mobileShowtimes(sched, '20261209').wk, '20261214');
  const stale = f.mobileShowtimes(sched, '20270201');
  assert.equal(stale.wk, '20270104');
  assert.equal(stale.ws, undefined, 'one week: no ws');
  assert.equal(f.mobileShowtimes(sched, null).wk, '20270104');
});

test('showtimes: no schedule or no valid weeks gives null', () => {
  assert.equal(f.mobileShowtimes(undefined, '20261207'), null);
  assert.equal(f.mobileShowtimes({ weeks: {} }, '20261207'), null);
  assert.equal(f.mobileShowtimes({ weeks: { bad: [] } }, '20261207'), null);
});

test('lottery/rush keeps the v5 keys and adds ty only when the source has a type', () => {
  const lr = f.mobileLotteryRush({
    rush: { type: 'general', price: 40, time: '10 AM', location: 'Box office' },
    lottery: { type: 'digital', platform: 'Telecharge', price: 49, url: 'https://rush.telecharge.com' },
    digitalRush: { price: 35 },
    specialLottery: { name: 'HipTix', price: 30 },
  });
  assert.equal(lr.ru.ty, 'general');
  assert.equal(lr.lo.ty, 'digital');
  assert.equal('ty' in lr.dr, false);
  for (const k of ['p', 't', 'loc', 'inst', 'url', 'pl']) assert.ok(k in lr.ru, `ru.${k}`);
  assert.equal(lr.ru.p, 40);
  assert.equal(lr.sl.nm, 'HipTix');
  assert.equal(f.mobileLotteryRush({ _lastScrapedAt: 'x' }), null);
  assert.equal(f.mobileLotteryRush(undefined), null);
});

test('other awards include OBA, Critics Circle, Evening Standard and WhatsOnStage', () => {
  const oth = f.mobileOtherAwards({
    oba: { wins: ['Best New Musical'], nominatedFor: ['Best New Musical'] },
    criticsCircle: { wins: [], nominatedFor: ['Best New Play'] },
    eveningStandard: { wins: ['Best Play'], nominatedFor: ['Best Play'] },
    whatsOnStage: { wins: ['A', 'B'], nominatedFor: ['A', 'B', 'C'] },
    dramadesk: { wins: [], nominatedFor: [] },
  });
  assert.deepEqual(oth.map(o => o.n), ['WhatsOnStage', 'OBA Award', 'Evening Standard', 'Critics Circle']);
  assert.deepEqual(oth[0], { n: 'WhatsOnStage', w: 2, nm: 3 });
  assert.deepEqual(f.mobileOtherAwards(undefined), []);
});

test('every ceremony in src/config/ceremonies.ts has a label, keyed by its awards.json name', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../../src/config/ceremonies.ts', import.meta.url), 'utf8');
  const shorts = [...src.matchAll(/short:\s*'([^']+)'/g)].map(m => m[1]);
  const labels = new Set(f.OTHER_CEREMONY_LABELS.map(([, l]) => l));
  for (const s of shorts) assert.ok(labels.has(s), `ceremonies.ts "${s}" missing from OTHER_CEREMONY_LABELS`);
});

test('ticket links carry pf only for a positive numeric price', () => {
  assert.deepEqual(f.mobileTicketLinks([
    { platform: 'TodayTix', url: 'https://t', priceFrom: 67 },
    { platform: 'Telecharge', url: 'https://c', isOfficial: true },
    { platform: 'X', url: 'https://x', priceFrom: 0 },
    { platform: 'Y', url: 'https://y', priceFrom: '50' },
  ]), [
    { p: 'TodayTix', u: 'https://t', pf: 67 },
    { p: 'Telecharge', u: 'https://c' },
    { p: 'X', u: 'https://x' },
    { p: 'Y', u: 'https://y' },
  ]);
  assert.deepEqual(f.mobileTicketLinks(undefined), []);
});

test('times from a ticket seller carry `sl`, others do not (BRO-10206)', () => {
  assert.equal(f.mobileShowtimes(sched, '20261207', true).sl, 1);
  assert.equal('sl' in f.mobileShowtimes(sched, '20261207'), false);
});
