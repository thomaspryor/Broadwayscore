import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeSchedules, sellerProductIsUnique } from './show-schedule-merge.js';
import { decideScheduleFailure } from './schedule-refresh-policy.js';

const now = new Date('2026-12-29T04:00:00.000Z');
const show = (id, todaytixId, category = 'west-end') => ({ id, todaytixId, category, status: 'open' });
const bway = show('play-west-end-name', 21, 'broadway');
const other = show('london', 22);
const future = { ...show('future', 23, 'broadway'), status: 'upcoming' };
const catalog = [bway, other, future];
const day = '2026-12-30';
const week = '20261228';
function row(time, index = 2, key = week) {
  return { weeks: { [key]: Array.from({ length: 7 }, (_, i) => ({ m: null, e: i === index ? time : null })) } };
}
const empty = { shows: {} };
const original = { currentMonday: week, shows: { [bway.id]: row('19:00'), future: row('18:30') } };
const listing = (product, time) => ({
  todaytixId: product, showtimes: { [day]: { e: 100 } }, byCurtain: { [day + 'T' + time]: 100 },
});
function sellerFor(dates, at = now, list = catalog) {
  const shows = {};
  for (const s of list) {
    const times = dates[s.id];
    if (times && Object.keys(times).length) shows[s.id] = listing(s.todaytixId, times[day]?.e || '19:00');
  }
  return { feed: { shows, lastUpdated: at.toISOString() }, dates };
}
const secondary = sellerFor({ london: { [day]: { e: '19:30' } }, [bway.id]: { [day]: { e: '20:00' } } });
const merge = (previous, extra = {}) => mergeSchedules({ previous, priorFeed: secondary.feed, catalog, now, ...extra });
const add = (previous, seller = secondary, extra = {}) => merge(previous, { seller, ...extra });
const refresh = (previous, primary = original, extra = {}) => merge(previous, { primary, ...extra });
const carry = add(original);

test('both writer orders preserve primary, future and supplemental shows, regardless of slug', () => {
  const before = structuredClone(carry);
  assert.deepEqual(refresh(carry), add(refresh(original)));
  assert.deepEqual(refresh(carry), carry);
  assert.deepEqual(carry, before);
  assert.deepEqual(carry.shows[bway.id], row('19:00'));
  assert.deepEqual(carry.shows.future, row('18:30'));
  assert.deepEqual(carry.shows.london, row('19:30'));
  assert.deepEqual(carry.supplements, { london: { product: 22, source: 'todaytix', observedAt: now.toISOString() } });
});

test('existing Broadway supplement yields entirely to the next primary schedule, never to the slug', () => {
  const first = add(empty);
  assert.equal(first.supplements[bway.id].product, 21);
  const next = refresh(first);
  assert.deepEqual(next.shows[bway.id], original.shows[bway.id]);
  assert.equal(next.supplements[bway.id], undefined);
  assert.deepEqual(add(next).shows[bway.id], original.shows[bway.id]);
});

test('seller replaces the full calendar, including removed days and changed times', () => {
  const first = add(original, sellerFor({ london: { [day]: { m: '14:00', e: '19:00' }, '2027-01-06': { e: '19:00' } } }));
  const next = add(first);
  assert.deepEqual(next.shows.london, row('19:30'));
  const dropped = add(next, sellerFor({ london: {} }));
  assert.equal(dropped.supplements.london, undefined);
  assert.equal(dropped.shows.london, undefined);
  assert.equal(refresh(dropped).shows.london, undefined);
});

test('failure or limited run never renews the clock, including across a primary write', () => {
  const plus = ms => new Date(+now + ms);
  const later = plus(48 * 3600 * 1000);
  const failed = add(carry, sellerFor({}, later), { now: later });
  assert.deepEqual(failed.supplements.london, carry.supplements.london);
  const then = refresh(failed, original, { now: later });
  assert.deepEqual(then.supplements.london, carry.supplements.london);
  const expired = plus(48 * 3600 * 1000 + 1);
  assert.equal(refresh(then, original, { now: expired }).shows.london, undefined);
  assert.equal(add(then, sellerFor({}, expired), { now: expired }).shows.london, undefined);
  assert.equal(refresh(carry, original, { now: plus(-1) }).shows.london, undefined);
});

test('week rollover prunes past weeks and keeps all days of the current week', () => {
  const at = new Date('2027-01-03T16:30:00.000Z');
  const dates = { london: { '2026-12-28': { e: '19:30' }, '2027-01-06': { e: '19:00' } } };
  const a = add(original, sellerFor(dates, at), { now: at });
  assert.equal(a.shows.london.weeks[week][0].e, '19:30');
  const later = new Date('2027-01-04T06:00:00.000Z');
  const b = add(a, sellerFor({}, later), { now: later });
  assert.equal(b.currentMonday, '20270104');
  assert.deepEqual(b.shows.london, row('19:00', 2, '20270104'));
});

test('New York keeps its Sunday performances after London has entered the next week', () => {
  const ny = show('ny', 88, 'off-broadway');
  const entries = [ny, other];
  const run = (iso, sunday) => {
    const now = new Date(iso);
    const data = { [sunday]: { e: '20:00' } };
    const seller = sellerFor({ ny: data, london: data }, now, entries);
    return add(empty, seller, { now, catalog: entries });
  };
  for (const [sunday, key, midnightUK, midnightNY, next] of [
    ['2027-01-03', '20261228', '2027-01-04T00:00Z', '2027-01-04T05:00Z', '20270104'],
    ['2027-03-14', '20270308', '2027-03-15T00:00Z', '2027-03-15T04:00Z', '20270315'],
    ['2027-06-06', '20270531', '2027-06-06T23:00Z', '2027-06-07T04:00Z', '20270607'],
  ]) {
    assert.ok(run(Date.parse(midnightUK) - 1, sunday).shows.london);
    const between = run(midnightUK, sunday);
    assert.equal(between.currentMonday, key);
    assert.equal(between.shows.ny.weeks[key][6].e, '20:00');
    assert.equal(between.shows.london, undefined);
    assert.ok(run(Date.parse(midnightNY) - 1, sunday).shows.ny);
    const rolled = run(midnightNY, sunday);
    assert.equal(rolled.currentMonday, next);
    assert.deepEqual(rolled.shows, {});
    const marker = refresh(between, { currentMonday: next, shows: {} },
      { now: new Date(midnightUK), catalog: entries });
    assert.equal(marker.currentMonday, key);
    assert.deepEqual(marker.shows, between.shows);
    const delayed = refresh(between, { currentMonday: key, shows: {} },
      { now: new Date(midnightNY), catalog: entries });
    assert.equal(delayed.currentMonday, key);
    assert.deepEqual(delayed.shows, {});
  }
});

test('a verified New York schedule expires after its final local evening', () => {
  const id = 'imitation-of-life-off-broadway-2026';
  const catalog = [show(id, 46309, 'off-broadway')];
  const run = iso => {
    const now = new Date(iso);
    return add(empty, sellerFor({ [id]: {} }, now, catalog), { now, catalog });
  };
  assert.equal(run('2027-01-04T00:01Z').shows[id].weeks[week][6].e, '19:30');
  assert.equal(run('2027-01-04T05:00Z').shows[id], undefined);
});


test('closed shows, changed products and ambiguous assignments cannot inherit a calendar', () => {
  for (const shows of [[{ ...other, status: 'closed' }], [{ ...other, todaytixId: 33 }], [other, show('extra', 22)]]) {
    const replacement = [bway, future, ...shows];
    assert.equal(refresh(carry, original, { catalog: replacement }).shows.london, undefined);
    assert.equal(add(carry, sellerFor({}), { catalog: replacement }).shows.london, undefined);
  }
});

test('an upcoming show takes seller times only when no other production shares its product', () => {
  const soon = { ...show('soon', 24), status: 'upcoming' };
  const listed = (list) => add(original, sellerFor({ soon: { [day]: { e: '19:30' } } }, now, list), { catalog: list }).shows;
  const alone = [bway, other, future, soon];
  assert.deepEqual(listed(alone).soon, row('19:30'));
  assert.equal(sellerProductIsUnique(soon, alone), true);
  // The run on now and its later return can carry one product: the dates may be either's.
  const shared = [...alone, show('current', 24)];
  assert.equal(listed(shared).soon, undefined);
  assert.equal(sellerProductIsUnique(soon, shared), false);
  // A closed run's leftover dates are told apart by the start date, so without one it counts as shared.
  const past = [...alone, { ...show('past', 24), status: 'closed' }];
  assert.equal(sellerProductIsUnique({ ...soon, previewsStartDate: '2027-03-01' }, past), true);
  assert.equal(sellerProductIsUnique({ ...soon, previewsStartDate: 'Spring 2027' }, past), false);
  // A date that cannot exist counts as unknown instead of stopping the daily job.
  assert.equal(sellerProductIsUnique({ ...soon, openingDate: '2027-13-01' }, past), false);
  // The primary Broadway calendar still wins for an upcoming show it covers.
  const both = add(original, sellerFor({ future: { [day]: { e: '20:00' } } }));
  assert.deepEqual(both.shows.future, original.shows.future);
});

test('legacy file can be rebuilt once from an exact current match, never an ambiguous product', () => {
  const legacy = { shows: structuredClone(carry.shows) };
  assert.deepEqual(refresh(legacy).shows.london, carry.shows.london);
  assert.deepEqual(refresh(original).shows.london, carry.shows.london);
  assert.equal(refresh({ ...original, supplements: {} }).shows.london, undefined);
  const wrong = structuredClone(legacy);
  wrong.shows.london = row('20:30');
  assert.equal(refresh(wrong).shows.london, undefined);
  for (const entry of [{ ...listing(22, '19:30'), todaytixId: 33 },
    { ...listing(22, '19:30'), byCurtain: { [day + 'T19:00']: 100, [day + 'T19:30']: 100 } },
    { ...listing(22, '19:30'), byCurtain: { '2027-01-06T19:30': 100 } }]) {
    const priorFeed = { ...secondary.feed, shows: { london: entry } };
    assert.equal(refresh(legacy, original, { priorFeed }).shows.london, undefined);
  }
  const stale = { ...secondary.feed, lastUpdated: '2026-12-26T08:00:00.000Z' };
  assert.equal(refresh(legacy, original, { priorFeed: stale }).shows.london, undefined);
});

test('secondary weeks cannot make a failed primary look healthy, even for legacy ID shapes', () => {
  const ids = Array.from({ length: 12 }, (_, i) => 's' + i);
  const shows = Object.fromEntries(ids.map(id => [id, { weeks: { ...row('19:00').weeks, ...row('19:00', 2, '20270201').weeks } }]));
  const check = (file, catalogIds) => decideScheduleFailure(file, now, undefined, new Set(catalogIds)).fatal;
  assert.equal(check({ shows }, ids), false);
  assert.equal(check({ shows }, ids.slice(0, 9)), true);
  assert.equal(check({ shows, supplements: { s0: {}, s1: {}, s2: {} } }, ids), true);
});

test('reject malformed prior state, invalid clocks, bad source attribution or malformed primary', () => {
  for (const bad of [{ shows: [] }, { shows: { london: {} } }, { shows: { london: row('29:00') } },
    { shows: { london: row('19:00', 2, '20270231') } }, { shows: { london: { weeks: { [week]: [] } } } },
    { ...carry, supplements: null }, { ...carry, supplements: { london: { source: 'todaytix' } } }]) {
    assert.throws(() => refresh(bad));
    assert.throws(() => add(bad));
  }
  assert.throws(() => refresh(carry, { currentMonday: week, shows: { london: row('19:00') } }));
  assert.throws(() => refresh(carry, { currentMonday: week, shows: [] }));
  assert.throws(() => add(carry, secondary, { priorFeed: null }));
});

test('verified published calendars apply only on empty, carry no sale IDs and expire', () => {
  const cases = [
    ['eurotrash-off-west-end-2026', 46826, 13], ['imitation-of-life-off-broadway-2026', 46309, 7],
    ['the-lives-of-others-west-end-2026', 46914, 14], ['my-neighbour-totoro-west-end-2025', 25389, 8],
  ];
  for (const [id, product, n] of cases) {
    const production = show(id, product);
    const dates = { [id]: {} };
    const at = (now, data = dates, entry = production) =>
      add(empty, sellerFor(data, now, [entry]), { now, catalog: [entry] });
    const file = at(now);
    assert.equal(file.supplements[id].source, 'published');
    const days = Object.values(file.shows[id].weeks).flat();
    assert.equal(days.flatMap(Object.values).filter(Boolean).length, n);
    assert.ok(days.every(d => Object.keys(d).length === 2));
    assert.equal(at(new Date('2027-01-10T08:00:00Z')).shows[id], undefined);
    assert.equal(at(now, dates, { ...production, todaytixId: 7 }).shows[id], undefined);
    assert.equal(at(now, dates, { ...production, closingDate: '2026-12-28' }).shows[id], undefined);
    assert.deepEqual(at(now, { [id]: { [day]: { e: '20:30' } } }).shows[id], row('20:30'));
    assert.equal(at(now, {}).shows[id], undefined);
  }
});

test('the January 6 correction requires the precise production, original times and current corroboration', () => {
  const id = 'a-few-good-men-2026';
  const production = show(id, 47264, 'broadway');
  const date = '2027-01-06';
  const entry = { todaytixId: 47264, showtimes: { [date]: { m: 100, e: 200 } },
    byCurtain: { [date + 'T14:00']: 100, [date + 'T20:00']: 200 } };
  const input = row('19:00', 2, '20270104');
  input.weeks['20270104'][2].m = '14:00';
  const current = t => t.shows[id].weeks['20270104'][2].e;
  function run(lookup, stamp = now.toISOString(), original = input) {
    const priorFeed = { lastUpdated: stamp, shows: { [id]: lookup } };
    const data = { shows: { [id]: original }, currentMonday: week };
    const options = { catalog: [production], priorFeed };
    const result = refresh(empty, data, options);
    const otherOrder = add(data, { feed: priorFeed, dates: {} }, options);
    assert.equal(current(result), current(otherOrder));
    return current(result);
  }
  assert.equal(run(entry), '20:00');
  assert.equal(input.weeks['20270104'][2].e, '19:00');
  assert.equal(run(entry, '2026-12-25T02:00:00.000Z'), '19:00');
  assert.equal(run({ ...entry, todaytixId: 47265 }), '19:00');
  assert.equal(run({ ...entry, byCurtain: { ...entry.byCurtain, [date + 'T19:00']: 300 } }), '19:00');
  assert.equal(run({ ...entry, byCurtain: { [date + 'T20:00']: 200 } }), '19:00');
  assert.equal(run(entry, undefined, row('19:30', 2, '20270104')), '19:30');
});
test('a primary dropping a production can hand it back to a current seller in either order', () => {
  const start = { ...original, supplements: {} };
  const changed = { currentMonday: week, shows: { future: original.shows.future } };
  const left = refresh(add(start), changed);
  const right = add(refresh(start, changed));
  assert.deepEqual(left.shows[bway.id], row('20:00'));
  assert.deepEqual(left, right);
  assert.equal(refresh(add(start), changed, { priorFeed: { shows: {} } }).shows[bway.id], undefined);
  const dropped = add(left, sellerFor({ [bway.id]: {} }));
  assert.equal(refresh(dropped, changed).shows[bway.id], undefined);
});

test('when a seller retracts the January correction, use the original Broadway time', () => {
  const id = 'a-few-good-men-2026';
  const catalog = [show(id, 47264, 'broadway')];
  const date = '2027-01-06';
  const input = row('19:00', 2, '20270104');
  input.weeks['20270104'][2].m = '14:00';
  const apply = (previous, time) => {
    const entry = { todaytixId: 47264, showtimes: { [date]: { m: 100, e: 200 } },
      byCurtain: { [date + 'T14:00']: 100, [date + 'T' + time]: 200 } };
    const feed = { lastUpdated: now.toISOString(), shows: { [id]: entry } };
    return add(previous, { feed, dates: { [id]: { [date]: { m: '14:00', e: time } } } }, { catalog });
  };
  const read = state => state.shows[id].weeks['20270104'][2].e;
  const first = apply({ shows: { [id]: input } }, '20:00');
  assert.equal(read(first), '20:00');
  assert.deepEqual(apply(first, '20:00'), first);
  assert.equal(read(apply(first, '19:00')), '19:00');
  const direct = refresh(first, { currentMonday: week, shows: first.shows }, { catalog, priorFeed: empty });
  assert.equal(read(apply(direct, '19:00')), '20:00'); // now confirmed by the primary
});

test('a lost or reassigned legacy product cannot turn a supplement into a primary calendar', () => {
  const id = 'its-a-wonderful-life-a-live-radio-play-2026';
  const previous = { shows: { [id]: row('19:00') } };
  const priorFeed = { lastUpdated: now.toISOString(), shows: { [id]: listing(48284, '19:00') } };
  for (const product of [undefined, 999]) {
    const catalog = [show(id, product, 'broadway')];
    assert.equal(add(previous, sellerFor({}), { priorFeed, catalog }).shows[id], undefined);
  }
});

test('limited or failed seller during a handoff keeps only the prior observed times, never seat IDs', () => {
  const start = { ...original, supplements: {} };
  const omitted = { currentMonday: week, shows: { future: original.shows.future } };
  const later = new Date(+now + 3600 * 1000);
  const missed = sellerFor({}, later);
  const first = add(refresh(start, omitted), missed, { now: later });
  const held = add(start, missed, { now: later });
  assert.equal(held.shows[bway.id].weeks[week][2].e, '19:00');
  const second = refresh(held, omitted, { priorFeed: missed.feed, now: later });
  assert.deepEqual(second.shows[bway.id], row('20:00'));
  assert.deepEqual(first, second);
  assert.equal(second.supplements[bway.id].observedAt, now.toISOString());
  const options = { priorFeed: missed.feed, now: later };
  const again = add(held, missed, options);
  assert.deepEqual(refresh(again, omitted, options), second);
  const gone = add(held, sellerFor({ [bway.id]: {} }, later), options);
  assert.equal(refresh(gone, omitted, options).shows[bway.id], undefined);
  assert.equal(refresh(again, omitted, { ...options, now: new Date(+now + 48 * 3600 * 1000 + 1) }).shows[bway.id], undefined);
  const moved = [{ ...bway, todaytixId: 87 }, other, future];
  assert.equal(refresh(again, omitted, { ...options, catalog: moved }).shows[bway.id], undefined);
});

const MATCH_STUB = `
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  // Read the throwaway catalogue next to this generated fixture, never the checkout.
  exports.loadShows = () => JSON.parse(readFileSync(join(__dirname, '../../data/shows.json'), 'utf8')).shows;
  exports.matchTitleToShow = (title, shows) => ({ show: shows.find(s => s.title === title), confidence: 'high' });
`;
const API_STUB = `
  const shows = require('../../list.json');
  exports.fetchPage = async () => ({ content: '<script>currentMonday:"20261228",shows:' + JSON.stringify(shows) + '</script>' });
  exports.fetchJSON = async url => {
    const key = new URL(url).searchParams.get('currentMonday');
    const day = new Date(Date.UTC(+key.slice(0,4), +key.slice(4,6)-1, +key.slice(-2) + 7));
    return { currentMonday: day.toISOString().slice(0,10).replaceAll('-', ''),
      calendar: shows.map(s => ({ id: s.id, calendar: s.thisweek })) };
  };
`;
const SETUP = `
  global.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : ['2026-12-29T04:00:00.000Z'])); }
    static now() { return +new Date(); }
  };
  global.setTimeout = cb => cb();
  global.fetch = async () => ({ status: 200, headers: new Headers(), json: async () =>
    ({ data: [{ id: 414, localDate: '2026-12-30', localTime: '20:30' }] }) });
  require('node:https').request = () => { throw Error('unexpected request'); };
`;

// Run the unmodified CLIs in a throwaway directory. Keep the real slot,
// history, file publication and branch logic. No network or credentials.
function cliFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'schedules-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lib = join(dir, 'scripts/lib');
  mkdirSync(lib, { recursive: true });
  mkdirSync(join(dir, 'data'));
  for (const path of ['../scrape-lottery-rush.js', '../fetch-todaytix-showtimes.js',
    'show-schedule-merge.js', 'show-schedule-history.js', 'merge-show-schedule-history.js',
    'schedule-refresh-policy.js', 'lottery-stability-guard.js', 'lottery-rush-check.js',
    'todaytix-curtain-index.js', 'cli-help.js']) {
    copyFileSync(new URL(path, import.meta.url), join(lib, path));
  }
  const put = (path, body) => writeFileSync(join(dir, path), body);
  const classifier = fileURLToPath(new URL('./venue-classification.js', import.meta.url));
  put('scripts/lib/venue-classification.js', 'module.exports = require(' + JSON.stringify(classifier) + ');');
  for (const file of ['llm-usage-install', 'models', 'title-normalization', 'special-lottery']) {
    put('scripts/lib/' + file + '.js', 'module.exports = {};');
  }
  const broadway = Array.from({ length: 15 }, (_, i) => ({
    id: 'p' + i, title: 'Show ' + i, status: 'open', category: 'broadway',
  }));
  put('data/shows.json', JSON.stringify({ shows: [...broadway, other] }));
  put('data/todaytix-showtimes.json', JSON.stringify(secondary.feed));
  put('data/show-schedules.json', JSON.stringify({
    currentMonday: week, lastUpdated: now.toISOString(), shows: { london: row('19:30'), p0: row('20:00') },
  }));
  const entries = broadway.map((s, i) => ({ id: i + 1, title: s.title, thisweek: row('19:00').weeks[week] }));
  put('list.json', JSON.stringify(entries));
  put('scripts/lib/show-matching.js', MATCH_STUB);
  put('scripts/lib/scraper.js', API_STUB);
  put('setup.cjs', SETUP);
  function run(primary, ...args) {
    const script = primary ? 'scripts/scrape-lottery-rush.js' : 'scripts/fetch-todaytix-showtimes.js';
    const result = spawnSync(process.execPath, ['--require', './setup.cjs', script,
      ...(primary ? ['--source=bwayrush'] : []), ...args], {
      cwd: dir, env: { TZ: 'UTC' }, encoding: 'utf8', timeout: 15000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  }
  const read = file => JSON.parse(readFileSync(join(dir, 'data', file + '.json'), 'utf8'));
  return { run, read, put, history: () => existsSync(join(dir, 'data/show-schedule-history.json')) };
}

test('the CLI writers agree in both orders, publish no stale seats and archive only after replacement', t => {
  const results = [];
  for (const order of [[true, false], [false, true]]) {
    const { read, run, history } = cliFixture(t);
    const start = read('show-schedules');
    run(true, '--dry-run');
    run(false, '--dry-run');
    assert.deepEqual(read('show-schedules'), start);
    assert.equal(history(), false);
    for (const primary of order) {
      const out = run(primary);
      assert.doesNotMatch(out, /Extraction failed|could not archive/);
      assert.ok(history(), out);
      assert.ok(read('show-schedule-history').shows.p0);
      assert.ok(read('show-schedules').shows.london);
    }
    const result = read('show-schedules');
    assert.equal(Object.keys(result.shows).length, 16);
    assert.equal(result.shows.p0.weeks[week][2].e, '19:00');
    assert.equal(result.shows.london.weeks[week][2].e, '20:30');
    assert.equal(read('todaytix-showtimes').shows.london.byCurtain[day + 'T20:30'], 414);
    results.push(result);
  }
  assert.deepEqual(results[0], results[1]);
});

test('the Broadway writer and its archive use the same boundary before midnight in New York', t => {
  const { read, put, run } = cliFixture(t);
  put('scripts/lib/scraper.js', API_STUB.replace('20261228', '20270104'));
  put('setup.cjs', SETUP.replace('2026-12-29T04:00:00.000Z', '2027-01-04T00:01:00.000Z'));
  const prior = read('show-schedules');
  prior.shows.p0.weeks['20270104'] = row('18:00').weeks[week];
  put('data/show-schedules.json', JSON.stringify(prior));
  assert.doesNotMatch(run(true), /Extraction failed|could not archive/);
  assert.equal(read('show-schedules').currentMonday, week);
  const archive = read('show-schedule-history');
  assert.equal(archive.lastWeek, week);
  assert.ok(archive.shows.p0.weeks[week]);
  assert.equal(archive.shows.p0.weeks['20270104'], undefined);
});


test('a failed primary publication preserves all three prior files', t => {
  const { put, read, run, history } = cliFixture(t);
  const previous = read('show-schedules');
  const lookup = read('todaytix-showtimes');
  put('setup.cjs', SETUP + '\nrequire("node:fs").renameSync = () => { throw Error("interrupted replace"); };');
  assert.match(run(true), /interrupted replace/);
  assert.deepEqual(read('show-schedules'), previous);
  assert.deepEqual(read('todaytix-showtimes'), lookup);
  assert.equal(history(), false);
});
