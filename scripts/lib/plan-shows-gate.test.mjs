// BRO-8228: a fix plan that would make "Run data validation" fail is refused before it is pushed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decidePlanShows, planShowErrors, runShowChecks, isEnforced } = require('./plan-shows-gate.js');
const ROOT = path.join(import.meta.dirname, '..', '..');

const failed = (...errors) => ({ exitCode: 1, output: [...errors.map((e) => `❌ ERROR: ${e}`), `❌ FAILED: ${errors.length} error(s) found`].join('\n') });
const clean = { exitCode: 0, output: '' };
const crashed = { exitCode: 1, output: 'TypeError: x is not a function' };
const row = (id, over) => ({ id, slug: id, title: id, ...over });
const decide = (before, after, beforeRows, afterRows) => decidePlanShows({ before, after, beforeRows, afterRows });
const CLONED = 'Show "The Choir of Man" (choir-owe-2026) has openingDate identical to same-title sibling (choir-tour-2026)';

test('a show the plan broke is reported; one it did not touch, or that was failing already, is not', () => {
  const old = row('choir-owe-2026', { openingDate: '2026-01-02' }); const tour = row('choir-tour-2026');
  const set = { ...old, openingDate: '2026-01-01' };
  assert.deepEqual(decide(clean, failed(CLONED), [old, tour], [set, tour]), [CLONED]);
  assert.deepEqual(decide(clean, failed(CLONED), [tour], [set, tour]), [CLONED], 'an added row');
  assert.deepEqual(decide(failed(CLONED), failed(CLONED), [old, tour], [set, tour]), []);
  // The two runs can disagree about a row the plan never touched.
  assert.deepEqual(decide(clean, failed(CLONED), [old, tour, row('z-1')], [old, tour, row('z-1', { type: 'play' })]), []);
});

test('repairing one item of a list error is not a new error; adding one is', () => {
  const dup = (id, slug) => row(id, { slug });
  const before = [dup('a-1', 'a'), dup('a-2', 'a'), dup('b-1', 'b'), dup('b-2', 'b'), dup('c-1', 'c')];
  const fixedA = before.map((r) => (r.id === 'a-2' ? dup('a-2', 'a-two') : r));
  assert.deepEqual(decide(failed('Duplicate slugs: a, b'), failed('Duplicate slugs: b'), before, fixedA), []);
  const addedC = [...fixedA, dup('c-2', 'c')];
  assert.deepEqual(decide(failed('Duplicate slugs: a, b'), failed('Duplicate slugs: b, c'), before, addedC), ['Duplicate slugs: c']);
  const ids = [row('a-1'), row('a-1', { title: 'x' }), row('b-1'), row('b-1', { title: 'x' })];
  assert.deepEqual(decide(failed('Duplicate show IDs: a-1, b-1'), failed('Duplicate show IDs: b-1'), ids, ids.slice(1)), []);
});

test('an old error whose wording the plan changed is not a new error', () => {
  const missing = (t) => `Show "${t}" missing required field: venue`;
  const old = row('old-2020', { title: 'Old' });
  assert.deepEqual(decide(failed(missing('Old')), failed(missing('New Name')), [old], [{ ...old, title: 'New Name' }]), []);
  assert.deepEqual(decide(failed(missing('Old')), failed(missing('Old')), [old], [row('old-2021', { title: 'Old' })]), [], 'the same row under a new id');
  const venue = row('good-2020', { title: 'Good', venue: 'The Tank' });
  assert.deepEqual(decide(clean, failed(missing('Good')), [venue], [{ ...venue, venue: null }]), [missing('Good')]);
  const shared = (n, ids) => `Shared ibdbUrl https://x/1 across ${n} shows: ${ids} — each IBDB production maps to one show`;
  const three = ['a-1', 'a-2', 'a-3'].map((id) => row(id, { ibdbUrl: 'https://x/1' }));
  assert.deepEqual(decide(failed(shared(3, 'a-1, a-2, a-3')), failed(shared(2, 'a-1, a-2')), three, [three[0], { ...three[1], type: 'play' }, row('a-3')]), []);
});

test('a missing image file is never the plan\'s: that check depends on a live lookup', () => {
  const gone = 'Show "a-1" images.poster: local image file does not exist ("/images/shows/a-1/poster.jpg")';
  assert.deepEqual(decide(clean, failed(gone), [row('a-1')], [row('a-1', { type: 'play' })]), []);
});

test('a crash after the plan is reported; a killed run or a validator already broken is not', () => {
  const [b, a] = [[row('a-1')], [row('a-1', { type: 'play' })]];
  assert.equal(decide(clean, crashed, b, a).length, 1);
  assert.deepEqual(decide(clean, { exitCode: -1, output: '' }, b, a), []);
  assert.deepEqual(decide(crashed, crashed, b, a), []);
});

test('the file decides whether to check: any changed bytes, one run when it passes, old rows from a removed copy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-shows-test-'));
  try {
    const showsFile = path.join(dir, 'shows.json');
    const json = (...shows) => JSON.stringify({ shows });
    const beforeShows = Buffer.from(json(row('choir-tour-2026')));
    const never = () => assert.fail('must not run');
    fs.writeFileSync(showsFile, beforeShows);
    assert.deepEqual(planShowErrors({ root: '/r', beforeShows, showsFile, run: never, env: {} }), []);
    fs.writeFileSync(showsFile, json(row('choir-tour-2026'), row('choir-owe-2026')));
    const calls = [];
    const runner = (after) => (root, file) => { calls.push(file); return file ? clean : after; };
    assert.deepEqual(planShowErrors({ root: '/r', beforeShows, showsFile, run: runner(clean), env: {} }), []);
    assert.deepEqual(calls, [null]);
    assert.deepEqual(planShowErrors({ root: '/r', beforeShows, showsFile, run: runner(failed(CLONED)), env: {} }), [CLONED]);
    assert.equal(calls.length, 3);
    assert.equal(fs.existsSync(calls[2]), false);
    assert.deepEqual(planShowErrors({ root: '/r', beforeShows: null, showsFile, run: never, env: {} }), []);
    assert.deepEqual(planShowErrors({ root: '/r', beforeShows, showsFile, run: never, env: { PLAN_SHOWS_GATE_DISABLED: 'true' } }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

test('the plan runner checks every plan, run-script included, and refuses only when enforced', () => {
  assert.equal(isEnforced({}), false);
  assert.equal(isEnforced({ PLAN_SHOWS_GATE_ENFORCE: 'true' }), true);
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'execute-approved-fix.js'), 'utf8');
  const call = src.indexOf('const showErrors = newShowErrors(coreSnapshot);');
  const branch = src.indexOf('if (hasDataEdits || showsRefused) {');
  assert.ok(call > 0 && branch > call, 'asked before, not inside, the data-action branch');
  assert.match(src.slice(call, branch), /const showsRefused = showErrors\.length > 0 && .*isEnforced\(\)/);
  assert.match(src.slice(branch), /if \(showsRefused \|\| !runValidation\([^]*?rollbackDataFiles\(coreSnapshot\)/);
});
