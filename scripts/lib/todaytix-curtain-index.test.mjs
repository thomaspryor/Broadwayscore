import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { buildCurtainIndex, healthyCurtainCoverage, groupScheduleTimes } from './todaytix-curtain-index.js';

const date = '2026-12-26';
const item = (id, localTime, localDate = date) => ({ id, localDate, localTime });
const real = [item(11, '11:00'), item(15, '15:00'), item(19, '19:00')];

test('collisions remove both sides, even if the conflicting row arrived first', () => {
  const conflict = [item(11, '21:00'), item(17, '11:00'), item('15', '15:15'), item(90, '15:00')];
  for (const rows of [[...real, ...conflict], [...conflict, ...real], [...real, ...conflict, ...real]]) {
    assert.deepEqual(buildCurtainIndex(rows), { [date + 'T19:00']: 19 });
  }
  assert.deepEqual(buildCurtainIndex([real[0], real[0]]), { [date + 'T11:00']: 11 });
  assert.deepEqual(buildCurtainIndex([...real, item(11, '11:00', '2026-12-27'), item(19, 'bad')]),
    { [date + 'T15:00']: 15 });
});

test('the calendar only receives valid local dates and clocks', () => {
  const bad = [null, item(77, '25:00'), item(25, '1:00'), item(7, '02:89'),
    item(80, '21:00', '2026-02-29'), item(81, '11:00', '2026-11-31')];
  assert.deepEqual(groupScheduleTimes([...bad, ...real]), { [date]: real });
  assert.deepEqual(buildCurtainIndex(bad), {});
});

test('an isolated ambiguous slot falls back to the show page, never an unverified ID', t => {
  const { status, after, output } = run(t, [real.concat(item(12, '11:00')), ...Array(19).fill(real)]);
  assert.equal(status, 0, output);
  assert.match(output, /2\/61 invalid or ambiguous/);
  const first = JSON.parse(after['todaytix-showtimes.json']).shows.s1;
  assert.equal(first.byCurtain[date + 'T11:00'], undefined);
  assert.deepEqual(first.showtimes[date], { e: 19 });
});

test('coverage includes all prior slots and rejects wrongly typed IDs', () => {
  const shows = {};
  for (let n = 0; n < 20; n++) {
    shows[n] = { showtimes: { [date]: { m: 15 } }, byCurtain: { [date + 'T15:00']: 15 } };
  }
  shows[0].byCurtain = {};
  assert.equal(healthyCurtainCoverage(shows), true);
  shows[1].showtimes[date].m = '15';
  assert.equal(healthyCurtainCoverage(shows), false);
  assert.equal(healthyCurtainCoverage({}), false);
});

// Run the real CLI inside a disposable fixture. No network, global installs,
// sales events, workspace data writes or changes to the runner's clock.
function run(t, results, args = [], fault = '', statusFor = () => 'open', { maxCalls = Infinity, datesFor = () => ({}), env = {} } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'curtain-index-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(join(tmp, 'scripts/lib'), { recursive: true });
  for (const path of ['../fetch-todaytix-showtimes.js', 'cli-help.js', 'show-schedule-history.js',
    'merge-show-schedule-history.js', 'todaytix-curtain-index.js', 'show-schedule-merge.js']) {
    copyFileSync(new URL(path, import.meta.url), join(tmp, 'scripts/lib', path));
  }
  // The venue classifier also reads the real venue lists. Resolve those
  // from this checkout, while keeping all calendar writes in the fixture.
  const classifier = fileURLToPath(new URL('./venue-classification.js', import.meta.url));
  writeFileSync(join(tmp, 'scripts/lib/venue-classification.js'), 'module.exports = require(' + JSON.stringify(classifier) + ');');
  const data = join(tmp, 'data');
  mkdirSync(data);
  const put = (path, value) => writeFileSync(join(data, path), JSON.stringify(value));
  const ids = results.map((_, i) => i + 1);
  put('shows.json', { shows: ids.map(i => ({ id: 's' + i, todaytixId: i, status: statusFor(i), title: 'Sample', ...datesFor(i) })) });
  put('todaytix-showtimes.json', { shows: { previous: {} } });
  put('show-schedules.json', { shows: { s1: { weeks: {} }, 'closed-off-broadway': { weeks: {} } } });
  const snapshot = () => Object.fromEntries(readdirSync(data, { recursive: true, withFileTypes: true })
    .filter(f => f.isFile()).map(f => [f.name, readFileSync(join(f.parentPath, f.name), 'utf8')]));
  const before = snapshot();
  put('fixture.json', results);
  writeFileSync(join(tmp, 'setup.cjs'), `
    const fs = require('node:fs');
    const fixture = require('./data/fixture.json');
    fs.unlinkSync('./data/fixture.json');
    const calls = [];
    global.fetch = async url => {
      const id = Number(url.split('/').at(-2));
      calls.push(id);
      const value = fixture[id - 1];
      if (value === 'timeout') throw Error('timeout');
      if (value === '404') return new Response('', { status: 404 });
      if (value === 'invalid') return new Response('unparseable');
      const body = Array.isArray(value) ? { code: 200, data: value, pagination: null } : value;
      return Response.json(body, { status: body.statusCode || 200, headers: body.headers });
    };
    process.on('exit', () => fs.writeFileSync('calls.json', JSON.stringify(calls)));
    const timer = global.setTimeout;
    global.setTimeout = (cb, ms, ...args) => timer(cb, ms === 500 ? 0 : ms, ...args);
    if (process.env.FAULT) {
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (process.env.FAULT === 'rollback') {
          if (require('node:path').basename(from) === 'times') throw Error('failed publish');
          if (require('node:path').basename(from) === 'previous') throw Error('failed recovery');
        }
        if (to.endsWith(process.env.FAULT)) throw Error('test interrupted replace');
        return rename(from, to);
      };
    }
  `);
  const result = spawnSync(process.execPath, ['--require', './setup.cjs', 'scripts/fetch-todaytix-showtimes.js', ...args], {
    cwd: tmp, encoding: 'utf8', timeout: 15000, env: { TZ: 'UTC', FAULT: fault, ...env },
  });
  assert.ifError(result.error);
  assert.ok(existsSync(join(tmp, 'calls.json')), result.stderr);
  const help = args.some(arg => ['--help', '-h', '--help=1'].includes(arg));
  assert.deepEqual(JSON.parse(readFileSync(join(tmp, 'calls.json'))), help ? [] : args.includes('--limit') ? ids.slice(0, 1) : ids.slice(0, maxCalls));
  return { before, after: snapshot(), status: result.status, output: result.stdout + result.stderr };
}

test('help exits before requesting listings or replacing any files', t => {
  for (const flag of ['-h', '--help', '--help=1']) {
    const { status, output, before, after } = run(t, [real], [flag]);
    assert.equal(status, 0, output);
    assert.match(output, /Usage: node scripts\/fetch-todaytix-showtimes\.js/);
    assert.deepEqual(after, before);
  }
});

test('the full writer retains both dayparts, a middle performance and the preferred schedule', t => {
  const { status, after, output } = run(t, [real, [item(20, '13:00')]]);
  assert.equal(status, 0, output);
  const file = JSON.parse(after['todaytix-showtimes.json']);
  assert.equal(file.curtainVersion, 1);
  assert.deepEqual(file.shows.s1.showtimes[date], { m: 11, e: 19 });
  assert.equal(file.shows.s1.byCurtain[date + 'T15:00'], 15);
  const schedules = JSON.parse(after['show-schedules.json']).shows;
  assert.deepEqual(schedules.s1, { weeks: {} });
  assert.equal(schedules['closed-off-broadway'], undefined);
});

test('valid empty listings differ from failed or partial requests and do not refresh stale IDs', t => {
  const { status, after, output } = run(t, ['404', [], ...Array(8).fill(real)]);
  assert.equal(status, 0, output);
  const file = JSON.parse(after['todaytix-showtimes.json']);
  assert.equal(Object.keys(file.shows).length, 8);
  assert.equal(file.shows.s1, undefined);
  assert.equal(file.shows.previous, undefined);
});

test('declining a partial refresh leaves the previous feed, schedules and history alone', t => {
  for (const bad of ['timeout', '404', 'invalid', { data: {} }, { data: real, code: 500 },
    { data: real, pagination: { total: 6, offset: 0 } }, [{ ...real[0], showId: 91 }]]) {
    const { status, before, after } = run(t, [bad, real, real]);
    assert.equal(status, 1, JSON.stringify(bad));
    assert.deepEqual(after, before);
  }
});

test('partial HTTP responses, error envelopes and other products are request errors', t => {
  for (const fields of [{ statusCode: 206 }, { headers: { 'content-range': 'items 0-2/4' } },
    { partial: true }, { success: false }, { error: 'incomplete' }, { errors: ['partial'] }, { showId: 77 }]) {
    const { status, before, after } = run(t, [{ data: real, ...fields }, real, real]);
    assert.equal(status, 1, JSON.stringify(fields));
    assert.deepEqual(after, before);
  }
});

test('measure daypart coverage before bad clocks can disappear', t => {
  const week = Array.from({ length: 7 }, (_, n) => real.map(r =>
    item(n * 100 + r.id, r.localTime, '2026-12-' + (11 + n)))).flat();
  for (const rows of [[...week, item(1234, '25:00')], [...week, item(1234, '25:00', '2026-12-11')]]) {
    const { status, before, after } = run(t, [rows]);
    assert.equal(status, 1);
    assert.deepEqual(after, before);
  }
});

test('unsafe middle rows and low show coverage refuse the whole import', t => {
  for (const input of [[[], [], real], [real.concat(item(22, '15:00'))], [real.concat(item('15', '16:00'))],
    [real.concat(item(38, '25:66'))], [real.concat(null)]]) {
    const { status, before, after } = run(t, input);
    assert.equal(status, 1);
    assert.deepEqual(after, before);
  }
});

test('a second filesystem failure leaves the original schedule for manual recovery and refuses publication', t => {
  const { status, after, before, output } = run(t, [real], [], 'rollback');
  assert.equal(status, 1);
  assert.equal(after['todaytix-showtimes.json'], before['todaytix-showtimes.json']);
  assert.equal(after.previous, before['show-schedules.json']);
  assert.match(output, /failed publish/);
  assert.match(output, /failed recovery/);
  assert.match(output, /\.showtimes-\S+[/\\]previous/);
});

test('dry run makes no writes, limited runs still work, and a failed schedule replacement keeps the old feed', t => {
  const dry = run(t, [real], ['--dry-run']);
  assert.equal(dry.status, 0, dry.output);
  assert.deepEqual(dry.after, dry.before);
  const limited = run(t, [real, real], ['--limit', '1']);
  assert.equal(limited.status, 0, limited.output);
  for (const failAt of ['todaytix-showtimes.json', 'show-schedules.json']) {
    const interrupted = run(t, [real], [], failAt);
    assert.equal(interrupted.status, 1);
    assert.deepEqual(interrupted.after, interrupted.before);
  }
});

// BRO-10206: shows on sale before they open carry times for the trip planner.
test('upcoming shows are fetched, and their failures never block the running shows', t => {
  const soon = i => (i > 2 ? 'upcoming' : 'open');
  const ahead = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const { status, after, output } = run(t, [real, real, [item(30, '19:30', ahead)], 'timeout', 'timeout', '404', 'timeout'], [], '', soon);
  assert.equal(status, 0, output);
  assert.match(output, /2\/2 open shows and 1\/5 upcoming \(4 failed\)/);
  assert.match(output, /::warning::4\/5 requests for upcoming shows failed/);
  assert.deepEqual(Object.keys(JSON.parse(after['todaytix-showtimes.json']).shows).sort(), ['s1', 's2', 's3']);
  assert.ok(JSON.parse(after['show-schedules.json']).shows.s3, 'an upcoming show gets its calendar');
});

test('healthy upcoming listings cannot hide a failure of the running shows', t => {
  const { status, before, after } = run(t, ['timeout', 'timeout', real, real, real, real], [], '', i => (i > 2 ? 'upcoming' : 'open'));
  assert.equal(status, 1);
  assert.deepEqual(after, before);
});

test('upcoming shows are given up once the time budget is spent, and the running shows are kept', t => {
  const { status, after, output } = run(t, [real, real, real], [], '', i => (i > 1 ? 'upcoming' : 'open'), { maxCalls: 1, env: { UPCOMING_BUDGET_MS: '0' } });
  assert.equal(status, 0, output);
  assert.match(output, /::warning::2\/2 requests for upcoming shows failed \(2 not asked for: out of time\)/);
  assert.deepEqual(Object.keys(JSON.parse(after['todaytix-showtimes.json']).shows), ['s1']);
});

test('an upcoming show never takes dates from before its own run', t => {
  const ahead = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const [early, previews, opening] = [ahead(5), ahead(80), ahead(90)];
  const rows = [item(40, '19:30', early), item(41, '19:30', previews), item(42, '19:30', opening)];
  const dates = { 2: { previewsStartDate: previews, openingDate: opening }, 3: { openingDate: opening }, 4: { previewsStartDate: 'Spring 2027' } };
  const { after } = run(t, [real, rows, rows, rows], [], '', i => (i > 1 ? 'upcoming' : 'open'), { datesFor: i => dates[i] || {} });
  const feed = JSON.parse(after['todaytix-showtimes.json']).shows;
  assert.deepEqual(Object.keys(feed.s2.showtimes), [previews, opening]);
  assert.deepEqual(Object.keys(feed.s3.showtimes), [previews, opening], 'previews before a known opening are kept');
  assert.deepEqual(Object.keys(feed.s4.showtimes), [early, previews, opening]);
});

test('an upcoming calendar whose dates change format is a failure, not an empty calendar', t => {
  const { after, output } = run(t, [real, [item(60, '19:30', '03/01/2027')]], [], '', i => (i > 1 ? 'upcoming' : 'open'), { datesFor: i => (i > 1 ? { previewsStartDate: '2027-02-01' } : {}) });
  assert.deepEqual(Object.keys(JSON.parse(after['todaytix-showtimes.json']).shows), ['s1']);
  assert.match(output, /1\/1 requests for upcoming shows failed/);
});

test('an upcoming calendar that would lose a whole performance is not published', t => {
  // One bad row in 25 is under the 5% limit, but it is the day's last one, so that evening would vanish.
  const day = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const rows = Array.from({ length: 24 }, (_, i) => item(100 + i, `${String(9 + (i % 12)).padStart(2, '0')}:00`, day(30 + Math.floor(i / 12))));
  const { after } = run(t, [real, [...rows, item(200, '29:00', day(30))]], [], '', i => (i > 1 ? 'upcoming' : 'open'));
  assert.deepEqual(Object.keys(JSON.parse(after['todaytix-showtimes.json']).shows), ['s1']);
});

test('an upcoming calendar with unreadable performances is not published', t => {
  const { after, output } = run(t, [real, [item(50, '19:30'), item(51, 'bad')]], [], '', i => (i > 1 ? 'upcoming' : 'open'));
  assert.deepEqual(Object.keys(JSON.parse(after['todaytix-showtimes.json']).shows), ['s1']);
  assert.match(output, /1\/1 requests for upcoming shows failed/);
});
