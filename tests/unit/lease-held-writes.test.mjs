// BRO-8597: a fix-plan edit on a show an opening-night lane holds was reported 'applied', then the push
// reverted it. leaseHeldWrites must report it so execute-approved-fix stamps the plan 'partial'.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const guard = require('../../scripts/lib/opening-night-lane/lease-guard.js');

function repo() {
  const dir = makeTmpDir(after, 'lease-held-');
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  for (const f of ['held-show/vulture.json', 'free-show/review.json']) {
    fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), '{}\n');
  }
  git('add', '.'); git('commit', '-qm', 'init');
  return dir;
}
const fake = (shows) => ({ syncNow() {}, syncIfMissing() {}, revertableShowIds: () => ({ revert: shows }), leasedPendingChanges: guard.leasedPendingChanges });

test('an edit under a leased show is reported, and left in place', () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'held-show/vulture.json'), '{"isNonReview":true}\n');
  fs.writeFileSync(path.join(dir, 'free-show/review.json'), '{"x":1}\n');
  const reasons = guard.leaseHeldWrites(dir, fake(['held-show']));
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /held back: held-show\/vulture\.json is under held-show's opening-night lease/);
  // Reporting must not revert: the push step does that.
  assert.equal(fs.readFileSync(path.join(dir, 'held-show/vulture.json'), 'utf8'), '{"isNonReview":true}\n');
});

test('no lease, or no review-texts checkout, reports nothing', () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'held-show/vulture.json'), '{"isNonReview":true}\n');
  assert.deepEqual(guard.leaseHeldWrites(dir, fake([])), []);
  assert.deepEqual(guard.leaseHeldWrites(path.join(dir, 'missing'), fake(['held-show'])), []);
});

test('revertLeasedChanges still reverts the same paths it reports', () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'held-show/vulture.json'), '{"isNonReview":true}\n');
  fs.writeFileSync(path.join(dir, 'held-show/new.json'), '{}\n');
  assert.deepEqual(guard.leasedPendingChanges(dir, ['held-show']).sort(), ['held-show/new.json', 'held-show/vulture.json']);
  assert.deepEqual(guard.revertLeasedChanges(dir, ['held-show']).sort(), ['held-show/new.json', 'held-show/vulture.json']);
  assert.equal(fs.readFileSync(path.join(dir, 'held-show/vulture.json'), 'utf8'), '{}\n');
  assert.equal(fs.existsSync(path.join(dir, 'held-show/new.json')), false);
});

test('a rename out of a leased show and a _pending copy are both reported, each under its own show', () => {
  const dir = repo();
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('mv', 'held-show/vulture.json', 'free-show/vulture.json');
  fs.mkdirSync(path.join(dir, '_pending/held-show'), { recursive: true });
  fs.writeFileSync(path.join(dir, '_pending/held-show/stub.json'), '{}\n');
  const reasons = guard.leaseHeldWrites(dir, fake(['held-show']));
  assert.equal(reasons.length, 3);
  assert.ok(reasons.some((r) => r.startsWith("held back: held-show/vulture.json is under held-show's")));
  assert.ok(reasons.some((r) => r.startsWith('held back: free-show/vulture.json is part of a rename with a leased show')));
  assert.ok(reasons.some((r) => r.startsWith("held back: _pending/held-show/stub.json is under held-show's")));
});

test('a rename from a free show into a leased show is undone on both sides (no staged delete left behind)', () => {
  const dir = repo();
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('mv', 'free-show/review.json', 'held-show/review.json');
  const reverted = guard.revertLeasedChanges(dir, ['held-show']).sort();
  assert.deepEqual(reverted, ['free-show/review.json', 'held-show/review.json']);
  assert.equal(fs.readFileSync(path.join(dir, 'free-show/review.json'), 'utf8'), '{}\n');
  assert.equal(git('status', '--porcelain').toString(), '');
});

test('a review moved between pages is undone as a whole when either page is leased (BRO-10305)', () => {
  // The mover rewrites the record, so git sees an unrelated new file and a deletion. Half an undo lost the review.
  for (const [from, to] of [['free-show', 'held-show'], ['held-show', 'free-show']]) {
    const dir = repo();
    const file = from === 'free-show' ? 'review.json' : 'vulture.json';
    fs.rmSync(path.join(dir, from, file));
    fs.writeFileSync(path.join(dir, to, file), JSON.stringify({ reroutedFrom: from, fullText: 'x'.repeat(500) }));
    fs.writeFileSync(path.join(dir, 'free-show/unrelated.json'), JSON.stringify({ reroutedFrom: 'elsewhere' }));
    assert.deepEqual(guard.revertLeasedChanges(dir, ['held-show']).sort(), [`${from}/${file}`, `${to}/${file}`].sort());
    assert.equal(fs.existsSync(path.join(dir, from, file)), true);
    assert.equal(fs.existsSync(path.join(dir, to, file)), false);
    assert.equal(fs.existsSync(path.join(dir, 'free-show/unrelated.json')), true);
  }
  // An old page that was edited, not removed, is no half of a move.
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'free-show/review.json'), '{"x":1}\n');
  fs.writeFileSync(path.join(dir, 'held-show/review.json'), JSON.stringify({ reroutedFrom: 'free-show' }));
  assert.deepEqual(guard.revertLeasedChanges(dir, ['held-show']), ['held-show/review.json']);
});

test('leaseHeldWrites re-syncs before reading the lease set', () => {
  const dir = repo();
  const order = [];
  const g = { ...fake(['held-show']), syncNow() { order.push('now'); }, syncIfMissing() { order.push('missing'); } };
  guard.leaseHeldWrites(dir, g);
  assert.deepEqual(order, ['now', 'missing']);
  assert.equal(guard.syncNow({ env: {} }), 'not-ci');
  assert.equal(guard.syncNow({ env: { GITHUB_ACTIONS: 'true' }, run() { throw new Error('x'); } }), 'failed');
});

test('held writes across two leased shows are all reported, each under its own show', () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'held-show/vulture.json'), '{"isNonReview":true}\n');
  fs.writeFileSync(path.join(dir, 'free-show/review.json'), '{"wrongShow":true}\n');
  fs.writeFileSync(path.join(dir, 'held-show/new.json'), '{}\n');
  const reasons = guard.leaseHeldWrites(dir, fake(['held-show', 'free-show'])).sort();
  assert.equal(reasons.length, 3);
  assert.match(reasons[0], /^held back: free-show\/review\.json is under free-show's/);
  assert.match(reasons[1], /^held back: held-show\/new\.json is under held-show's/);
  assert.match(reasons[2], /^held back: held-show\/vulture\.json is under held-show's/);
});
