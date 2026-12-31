// BRO-8228: a fix plan that would make "Run data validation" fail is refused before it is pushed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decidePlanShows, planShowErrors, runShowChecks } = require('./plan-shows-gate.js');
const ROOT = path.join(import.meta.dirname, '..', '..');

const failed = (...errors) => ({ exitCode: 1, output: [...errors.map((e) => `❌ ERROR: ${e}`), `❌ FAILED: ${errors.length} error(s) found`].join('\n') });
const clean = { exitCode: 0, output: '' };
const crashed = { exitCode: 1, output: 'TypeError: x is not a function' };
const OLD = 'Show "Old" (old-2020) missing required field: venue';
const CLONED = 'Show "The Choir of Man" (the-choir-of-man-off-west-end-2026) has openingDate identical to same-title sibling (the-choir-of-man-uk-tour-regional-2026)';

test('only errors the plan added count', () => {
  assert.deepEqual(decidePlanShows({ before: clean, after: failed(CLONED) }), [CLONED]);
  assert.deepEqual(decidePlanShows({ before: failed(OLD), after: failed(OLD, CLONED) }), [CLONED]);
  assert.deepEqual(decidePlanShows({ before: failed(OLD), after: failed(OLD) }), [], 'someone else\'s error does not block the plan');
  assert.deepEqual(decidePlanShows({ before: failed(OLD), after: clean }), []);
});

test('a missing image counts only when the plan set that pointer', () => {
  // The origin/main lookup worked before the plan and failed after it, so an untouched pointer looks new.
  const gone = (id, value) => `Show "${id}" images.poster: local image file does not exist (${JSON.stringify(value)})`;
  const untouched = gone('warriors-2026', '/images/shows/warriors-2026/poster.jpg');
  const set = gone('nutcracker-2026', '/images/shows/nutcracker-2026/new.jpg');
  const beforeRows = [
    { id: 'warriors-2026', images: { poster: '/images/shows/warriors-2026/poster.jpg' } },
    { id: 'nutcracker-2026', images: { poster: '/images/shows/nutcracker-2026/old.jpg' } },
  ];
  assert.deepEqual(decidePlanShows({ before: clean, after: failed(untouched, set), beforeRows }), [set]);
  assert.equal(decidePlanShows({ before: clean, after: failed(gone('added-2026', '/images/x.jpg')), beforeRows }).length, 1, 'a row the plan added');
  const run = (root, file) => (file ? clean : failed(untouched));
  assert.deepEqual(planShowErrors({ root: '/r', beforeShows: Buffer.from(JSON.stringify({ shows: beforeRows })), run, env: {} }), []);
});

test('a crash after the plan refuses it; a validator that was already broken does not', () => {
  assert.equal(decidePlanShows({ before: clean, after: crashed }).length, 1);
  assert.deepEqual(decidePlanShows({ before: crashed, after: failed(CLONED) }), []);
  assert.deepEqual(decidePlanShows({ before: crashed, after: crashed }), []);
});

test('the old rows are checked only when the new ones fail, from a copy that is cleaned up', () => {
  const calls = [];
  const runner = (after) => (root, file) => {
    calls.push(file && fs.readFileSync(file, 'utf8'));
    return file ? clean : after;
  };
  assert.deepEqual(planShowErrors({ root: '/r', beforeShows: Buffer.from('OLD'), run: runner(clean), env: {} }), []);
  assert.deepEqual(calls, [null]);
  assert.deepEqual(planShowErrors({ root: '/r', beforeShows: Buffer.from('OLD'), run: runner(failed(CLONED)), env: {} }), [CLONED]);
  assert.deepEqual(calls, [null, null, 'OLD']);
  const never = () => assert.fail('must not run');
  assert.deepEqual(planShowErrors({ root: '/r', beforeShows: null, run: never, env: {} }), []);
  assert.deepEqual(planShowErrors({ root: '/r', beforeShows: Buffer.from('x'), run: never, env: { PLAN_SHOWS_GATE_DISABLED: 'true' } }), []);
});

test('the real validator names each past incident on the rows a plan leaves', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-shows-test-'));
  try {
    const row = (over) => ({ status: 'closed', category: 'off-broadway', type: 'play', venue: 'The Tank', openingDate: '2026-03-14', closingDate: '2026-03-21', slug: over.id, ...over });
    const file = path.join(dir, 'shows.json');
    fs.writeFileSync(file, JSON.stringify({ _meta: {}, shows: [
      row({ id: 'the-choir-of-man-off-west-end-2026', title: 'The Choir of Man', category: 'off-west-end', venue: 'New Wimbledon Theatre' }),
      row({ id: 'the-choir-of-man-uk-tour-regional-2026', title: 'The Choir of Man', category: 'regional', market: 'regional', venue: 'New Wimbledon Theatre, London (UK and Ireland Tour)' }),
      row({ id: 'the-bald-soprano-off-broadway-2026', title: 'The Bald Soprano', isRevival: false, tags: ['revival'], openingDate: '2026-04-02', closingDate: '2026-04-20' }),
      row({ id: 'the-full-monty-regional-2027', title: 'THE FULL MONTY', category: 'regional', market: 'regional', venue: 'Berkeley Rep, Berkeley, CA', openingDate: '2026-05-02', closingDate: '2026-05-20' }),
      row({ id: 'liberace-and-liza-a-tribute-west-end-2026', title: 'Liberace & Liza: A Tribute', category: 'west-end', venue: 'Lyric Theatre', openingDate: '2026-06-24', closingDate: null }),
    ] }));
    const { exitCode, output } = runShowChecks(ROOT, file);
    assert.equal(exitCode, 1);
    assert.match(output, /❌ FAILED: \d+ error\(s\) found/);
    for (const re of [
      /❌ ERROR: .*\(the-choir-of-man-off-west-end-2026\) has openingDate identical/,
      /❌ ERROR: .*\(the-bald-soprano-off-broadway-2026\) has isRevival:false but a "revival" tag/,
      /❌ ERROR: .*\(the-full-monty-regional-2027\) looks shouted/,
      /❌ ERROR: .*\(liberace-and-liza-a-tribute-west-end-2026\) is a closed West End show with no closingDate/,
    ]) assert.match(output, re);
    assert.doesNotMatch(output, /Aggregator|reviews from reviews\.json/, 'only the show checks run');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the plan runner asks the gate before it keeps a shows.json change', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'execute-approved-fix.js'), 'utf8');
  const call = src.indexOf('newShowErrors(coreSnapshot)');
  assert.ok(call > 0);
  const after = src.slice(call);
  assert.match(after, /if \(showErrors\.length \|\| !runValidation\([^]*?rollbackDataFiles\(coreSnapshot\)/);
});
