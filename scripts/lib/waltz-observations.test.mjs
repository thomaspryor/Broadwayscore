import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeTmpDir } from './tmpdir-for-tests.js';
import { nextHistory, saveHistory } from './waltz-observations.js';

const slug = 'example-2025';
const show = { slug, openingDate: '2025-01-10' };
const match = n => n === 'Example' ? show : null;
const now = '2026-12-24T09:01:00.000Z';
const date = '2026-12-20';
const post = (pct, id = 'abc123', day = date) => ({
  id, created_utc: Date.parse(day + 'T17:00:00Z') / 1000, permalink: '/r/Broadway/comments/' + id + '/grosses/',
  selftext: '***Example***\nEstimated percentage recouped: ' + pct + '\n\nOTHER PRIVATE WORDS',
});
const opts = (posts, more = {}) => ({ source: 'archive', posts, now, records: { [slug]: {} }, match, ...more });

test('publication, first capture, last retrieval and last attempt are different clocks', () => {
  const a = nextHistory(null, opts([post('30%-50%')]));
  assert.deepEqual(a.rows, [{ slug, postId: 'abc123', publishedOn: date, recordedAt: now, pct: [30, 50], via: 'archive' }]);
  assert.equal(a.lastCompleteAt, now);
  assert.equal(a.newestPostAt, date + 'T17:00:00.000Z');
  assert.doesNotMatch(JSON.stringify(a), /PRIVATE WORDS|grosses|Example|https?:/);
  const later = '2026-12-25T08:00:00.000Z';
  const b = nextHistory(a, opts([post('30%-50%')], { now: later }));
  assert.deepEqual(b.rows, a.rows);
  assert.equal(b.lastCompleteAt, later);
  const c = nextHistory(b, opts([], { source: 'unavailable', now: '2026-12-25T09:00:00.000Z' }));
  assert.equal(c.status, 'unavailable');
  assert.deepEqual(c.rows, b.rows);
  assert.equal(c.lastCompleteAt, later);
  assert.equal(c.newestPostAt, b.newestPostAt);
  const d = nextHistory(c, opts([], { source: 'empty', now: '2026-12-26T07:00:00.000Z' }));
  assert.equal(d.status, 'empty');
  assert.equal(d.lastCompleteAt, d.attemptedAt);
  assert.equal(d.newestPostAt, c.newestPostAt);
  const e = nextHistory(d, opts([post('0%', 'abc126', '2026-09-12')], { now: '2026-12-26T07:01:00.000Z' }));
  assert.equal(e.status, 'stale');
  assert.equal(e.newestPostAt, c.newestPostAt);
  assert.equal(e.rows.length, 2);
});

test('carry a known figure once, then retain corrections, lower values and distinct same-day posts', () => {
  const records = { [slug]: { analystRecoupPct: [20, 40], analystRecoupAsOf: date,
    analystRecoupUrl: 'https://www.reddit.com/r/Broadway/comments/abc123/grosses/', recouped: false } };
  const old = JSON.stringify(records);
  const pull = pct => opts([post('0%', 'abc125', '2026-12-21'), post('0%', 'abc124'), post(pct)], { records });
  const a = nextHistory(null, pull('10%'));
  assert.equal(a.rows[0].via, 'carried');
  assert.deepEqual(a.rows.map(r => r.pct), [[20, 40], [10, 10], [0, 0], [0, 0]]);
  assert.deepEqual(nextHistory(a, pull('10%')), a);
  const b = nextHistory(a, pull('20%-40%'));
  assert.equal(b.rows.length, 5);
  assert.deepEqual(b.rows.at(-1).pct, [20, 40]);
  assert.equal(b.rows.at(-1).via, 'archive');
  assert.equal(a.rows.length, 4);
  assert.equal(JSON.stringify(records), old);
  const failed = nextHistory(null, { ...pull('50%'), source: 'unavailable', posts: [] });
  assert.equal(failed.rows.length, 0);
  assert.equal(failed.lastCompleteAt, null);
});

test('ignore unrelated productions and refuse missing attribution on a matched observation', () => {
  const unknown = { ...post('10%'), permalink: '/r/Broadway/comments/someone/other/' };
  assert.throws(() => nextHistory(null, opts([unknown])), /Invalid private analyst history/);
  for (const input of [opts([post('10%')], { records: {} }), opts([post('201%')]),
    opts([post('10%', 'xyz123', '2019-01-01')]), opts([post('5%')], { match: () => null })]) {
    assert.equal(nextHistory(null, input).rows.length, 0);
  }
  const valid = nextHistory(null, opts([post('10%')]));
  const malformed = { ...post('10%'), permalink: '/r/Broadway/comments/abc123/post/' };
  const badSlug = { ...show, slug: 'wrong/slug' };
  assert.throws(() => nextHistory(valid, opts([malformed], { records: { [badSlug.slug]: {} }, match: () => badSlug })));
  const stale = nextHistory(null, opts([post('10%', 'abcd34', '2026-10-11')]));
  assert.equal(stale.status, 'stale');
  assert.equal(stale.newestPostAt, '2026-10-11T17:00:00.000Z');
  for (const unsafe of [{}, { ...valid, more: 'leak' }, { ...valid, rows: [null] },
    { ...valid, rows: [{ ...valid.rows[0], pct: [1, null] }] }, { ...valid, newestPostAt: '2026-09-31T00:00:00.000Z' }]) {
    assert.throws(() => nextHistory(unsafe, opts([])));
  }
});

function storage(t) {
  const root = fs.realpathSync(makeTmpDir(t, 'analyst-data-'));
  const run = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe', env: { PATH: process.env.PATH, HOME: root } });
  run('init', '-q');
  run('remote', 'add', 'origin', 'https://github.com/thomaspryor/broadway-scorecard-data.git');
  return { root, run, file: path.join(root, 'analytics/weekly-analyst.json') };
}

test('an archive date corrects a carried date once without rewriting the research record', () => {
  const records = { [slug]: { analystRecoupPct: [10, 10], analystRecoupAsOf: '2026-12-19',
    analystRecoupUrl: 'https://www.reddit.com/r/Broadway/comments/abc123/grosses/' } };
  for (const pct of ['10%', '15%']) {
    const input = opts([post(pct)], { records });
    const old = nextHistory(null, opts([post('0%', 'abc124')], { records }));
    const fresh = nextHistory(old, input);
    assert.deepEqual(old.rows.map(r => r.via), ['carried', 'archive']);
    assert.deepEqual(fresh.rows.slice(0, 2), old.rows);
    assert.equal(fresh.rows.at(-1).publishedOn, date);
    assert.equal(fresh.rows.at(-1).postId, 'abc123');
    assert.equal(fresh.rows.at(-1).via, 'archive');
    assert.deepEqual(nextHistory(fresh, input), fresh);
    assert.equal(nextHistory(null, input).rows.at(-1).publishedOn, date);
  }
});

test('only the expected private checkout can persist observations, never a raw post or temp file', t => {
  const { file, root, run } = storage(t);
  const input = opts([post('10%')]);
  saveHistory(root, input);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), nextHistory(null, input));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  saveHistory(root, input);
  assert.equal(run('ls-files', '--others', '--exclude-standard').toString().trim(), 'analytics/weekly-analyst.json');
  const prior = fs.readFileSync(file);
  const changed = opts([post('11%')], { now: '2026-12-24T10:00:00.000Z' });
  saveHistory(root, changed);
  saveHistory(root, changed);
  const amended = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(amended.rows.map(r => r.pct), [[10, 10], [11, 11]]);
  assert.deepEqual(amended.rows[0], JSON.parse(prior).rows[0]);
  run('remote', 'set-url', 'origin', 'https://github.com/thomaspryor/Broadwayscore.git');
  assert.throws(() => saveHistory(root, changed));
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), amended);
});

test('broken data, symlinks, another writer and rename errors leave originals intact', t => {
  for (const type of ['parent', 'root', 'link', 'damage', 'lock', 'stage', 'rename']) {
    const { root, file } = storage(t);
    const input = opts([post('10%')]);
    saveHistory(root, input);
    const lock = path.join(root, '.git/weekly-analyst.lock');
    const stage = path.join(root, '.git/weekly-analyst.next');
    const real = file + '.saved';
    let target = root;
    if (type === 'parent') {
      fs.renameSync(path.dirname(file), root + '/original');
      fs.symlinkSync(root + '/original', path.dirname(file), 'dir');
    }
    if (type === 'root') {
      target = root + '/linked';
      fs.symlinkSync(root, target, 'dir');
    }
    if (type === 'link') {
      fs.renameSync(file, real);
      fs.symlinkSync(real, file);
    }
    if (type === 'damage') fs.writeFileSync(file, '{');
    if (type === 'lock') fs.writeFileSync(lock, 'other');
    if (type === 'stage') fs.writeFileSync(stage, 'other');
    if (type === 'rename') t.mock.method(fs, 'renameSync', () => { throw Error('disk'); });
    const before = fs.readFileSync(file);
    assert.throws(() => saveHistory(target, opts([post('20%')])), type);
    assert.deepEqual(fs.readFileSync(file), before);
    if (type === 'lock') assert.equal(fs.readFileSync(lock, 'utf8'), 'other');
    else assert.equal(fs.existsSync(lock), false);
    if (type === 'stage') assert.equal(fs.readFileSync(stage, 'utf8'), 'other');
    else assert.equal(fs.existsSync(stage), false);
    if (type === 'rename') t.mock.restoreAll();
  }
});

test('the exclusive lock covers publication and directory sync', t => {
  const { root, file } = storage(t);
  const input = opts([post('10%')]);
  const sync = fs.fsyncSync;
  let confirmed = false;
  t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory() && fs.existsSync(file)) {
      assert.ok(fs.existsSync(path.join(root, '.git/weekly-analyst.lock')));
      assert.throws(() => saveHistory(root, input), { code: 'EEXIST' });
      confirmed = true;
    }
    sync(fd);
  });
  saveHistory(root, input);
  assert.equal(confirmed, true);
});
