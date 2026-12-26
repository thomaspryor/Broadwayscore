import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// The real CLI guard lives at scripts/check-orphan-commits.js — require it so a
// change to its detection logic breaks this test (CLAUDE.md §15).
const { findOrphanCommits, findOrphanShasFromCompare, resolveRange, parseArgs, objectNamesParent } = require('../check-orphan-commits.js');

test('flags a commit line with no parents (a root/orphan commit)', () => {
  // `git rev-list --parents` output: "<commit> [<parent>...]".
  const out = [
    'aaaa1111 bbbb2222', // normal: one parent
    'cccc3333', // ORPHAN: no parents
    'dddd4444 eeee5555 ffff6666', // merge: two parents
  ].join('\n');
  assert.deepEqual(findOrphanCommits(out), ['cccc3333']);
});

test('reproduces the #209 shape: a parentless full-tree root inside the range', () => {
  // The real incident: 53ff06a4a7a had an empty parent list.
  const out = '53ff06a4a7a201714776964fdb7ce68563fa49b4';
  assert.deepEqual(findOrphanCommits(out), ['53ff06a4a7a201714776964fdb7ce68563fa49b4']);
});

test('a clean range (every commit parented) yields no orphans', () => {
  const out = ['1111 0000', '2222 1111', '3333 2222 aaaa'].join('\n');
  assert.deepEqual(findOrphanCommits(out), []);
});

test('finds multiple orphans and preserves git order', () => {
  const out = ['aaaa', 'bbbb cccc', 'dddd'].join('\n');
  assert.deepEqual(findOrphanCommits(out), ['aaaa', 'dddd']);
});

test('empty / whitespace-only output is clean', () => {
  assert.deepEqual(findOrphanCommits(''), []);
  assert.deepEqual(findOrphanCommits('\n  \n'), []);
});

test('tolerates blank lines and extra whitespace between fields', () => {
  const out = '  aaaa   bbbb  \n\n   cccc   \n';
  assert.deepEqual(findOrphanCommits(out), ['cccc']);
});

test('resolveRange parses --range=BASE..HEAD', () => {
  assert.deepEqual(resolveRange({ range: 'origin/main..HEAD' }), {
    base: 'origin/main',
    head: 'HEAD',
  });
});

test('resolveRange defaults head to HEAD when only base given', () => {
  assert.deepEqual(resolveRange({ base: 'origin/main' }), { base: 'origin/main', head: 'HEAD' });
});

test('resolveRange maps GitHub before/after payload', () => {
  assert.deepEqual(resolveRange({ before: 'abc', after: 'def' }), { base: 'abc', head: 'def' });
});

test('resolveRange returns null when no base resolvable', () => {
  assert.equal(resolveRange({}), null);
  assert.equal(resolveRange({ head: 'HEAD' }), null);
});

test('parseArgs handles --k=v and bare flags', () => {
  const a = parseArgs(['--range=a..b', '--verbose']);
  assert.equal(a.range, 'a..b');
  assert.equal(a.verbose, true);
});

// --- compare API mode (CI path — no local git history) ---

test('findOrphanShasFromCompare flags a commit whose parents array is empty', () => {
  const compare = {
    commits: [
      { sha: 'aaaa', parents: [{ sha: '0000' }] }, // normal
      { sha: 'bbbb', parents: [] }, // ORPHAN (root)
      { sha: 'cccc', parents: [{ sha: 'aaaa' }, { sha: 'zzzz' }] }, // merge
    ],
  };
  assert.deepEqual(findOrphanShasFromCompare(compare), ['bbbb']);
});

test('findOrphanShasFromCompare passes a normal push (all parented)', () => {
  const compare = {
    commits: [
      { sha: 'aaaa', parents: [{ sha: '0000' }] },
      { sha: 'bbbb', parents: [{ sha: 'aaaa' }] },
    ],
  };
  assert.deepEqual(findOrphanShasFromCompare(compare), []);
});

test('findOrphanShasFromCompare fails OPEN on missing/malformed parents (does not flag)', () => {
  // A commit with no `parents` field can't be judged → must NOT be flagged, else
  // a payload quirk would block a legitimate main push.
  const compare = { commits: [{ sha: 'aaaa' }, { sha: 'bbbb', parents: 'weird' }] };
  assert.deepEqual(findOrphanShasFromCompare(compare), []);
});

test('findOrphanShasFromCompare tolerates empty / missing commits array', () => {
  assert.deepEqual(findOrphanShasFromCompare({}), []);
  assert.deepEqual(findOrphanShasFromCompare({ commits: [] }), []);
  assert.deepEqual(findOrphanShasFromCompare(null), []);
});

// BRO-8968: a shallow-boundary commit looks parentless to rev-list but its raw
// object names a parent; only a commit with no parent header is an orphan.
test('objectNamesParent: parent header → not an orphan; none → orphan; unreadable → orphan (fail closed)', () => {
  const p = 'a'.repeat(40);
  assert.equal(objectNamesParent(`tree ${'b'.repeat(40)}\nparent ${p}\nauthor x <x> 1 +0000\n\nmsg`), true);
  assert.equal(objectNamesParent(`tree ${'b'.repeat(40)}\nauthor x <x> 1 +0000\n\nparent ${p} in the message body`), false);
  assert.equal(objectNamesParent(null), false);
});
