// BRO-8849: a Void of a visual ask refused forever when the hold shared no history with main
// ("no merge base"), even though the held change was already on main (BRO-8416).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { changeOnMain, landedSameChange } = require('../lib/visual-approval.js');

const OPT = { allowNoBase: true };

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'void-nmb-'));
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (f, t) => fs.writeFileSync(path.join(dir, f), t);
  g('init', '-q', '-b', 'main');
  return { dir, g, write };
}

// The hold hangs off a commit main never had; its one commit changes f.txt from "old" to "new".
function build(mainHasChange) {
  const { dir, g, write } = repo();
  write('f.txt', 'old\n'); g('add', '.'); g('commit', '-qm', 'main base');
  g('checkout', '-q', '--orphan', 'hold');
  write('f.txt', 'old\n'); g('add', '.'); g('commit', '-qm', 'unrelated base');
  write('f.txt', 'new\n'); g('commit', '-qam', 'the held change');
  g('checkout', '-q', 'main');
  if (mainHasChange) { write('f.txt', 'new\n'); g('commit', '-qam', 'main ships it'); }
  return dir;
}

test('a hold with no merge base is settled when its own change is already on main', (t) => {
  const dir = build(true);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  assert.equal(changeOnMain('hold', dir, 'main', OPT), true);
});

test('a hold with no merge base still refuses when main lacks its change', (t) => {
  const dir = build(false);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  assert.equal(changeOnMain('hold', dir, 'main', OPT), false);
});

test('a hold that differs from main on a changed file still refuses', (t) => {
  const dir = build(true);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  fs.writeFileSync(path.join(dir, 'f.txt'), 'someone else\n');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'main diverges'], { cwd: dir });
  assert.equal(changeOnMain('hold', dir, 'main', OPT), false);
});

test('without opting in (the lander delete path) a hold with no merge base still throws', (t) => {
  const dir = build(true);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  assert.throws(() => changeOnMain('hold', dir, 'main'), /no merge base/i);
});

test('an empty tip commit proves nothing about main, so it is not settled', (t) => {
  const dir = build(true);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'checkout', '-q', 'hold'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'empty tip'], { cwd: dir });
  assert.equal(changeOnMain('hold', dir, 'main', OPT), false);
});

test('a bad hold ref still throws rather than reading as settled', (t) => {
  const dir = build(true);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  assert.throws(() => changeOnMain('no-such-ref', dir, 'main', OPT));
});

test('a parentless hold (nothing to compare against) throws, so the Void is refused', (t) => {
  const { dir, g, write } = repo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  write('f.txt', 'old\n'); g('add', '.'); g('commit', '-qm', 'main base');
  g('checkout', '-q', '--orphan', 'hold'); write('f.txt', 'new\n'); g('add', '.'); g('commit', '-qm', 'root only');
  g('checkout', '-q', 'main');
  assert.throws(() => changeOnMain('hold', dir, 'main', OPT));
});

// The change shipped as a commit naming the card, then later work edited the same line: reverse-apply cannot say so.
function shippedThenEdited(commitMsg, shippedText) {
  const { dir, g, write } = repo();
  write('f.txt', 'old\n'); g('add', '.'); g('commit', '-qm', 'base');
  g('checkout', '-q', '-b', 'hold'); write('f.txt', 'new\n'); g('commit', '-qam', 'the held change');
  g('checkout', '-q', 'main'); write('f.txt', shippedText); g('commit', '-qam', commitMsg);
  write('f.txt', 'newer\n'); g('commit', '-qam', 'BRO-9: later edit of the same line');
  return dir;
}

test('landedSameChange: a commit naming the card with the same change counts, even after later edits', (t) => {
  const dir = shippedThenEdited('fix(BRO-1): ships it', 'new\n');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  assert.equal(changeOnMain('hold', dir, 'main', OPT), false);
  assert.equal(landedSameChange('hold', 'BRO-1', 0, dir, 'main'), true);
});

test('landedSameChange: a commit that was later reverted does not count, even when the revert message omits the card', (t) => {
  const { dir, g, write } = repo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  write('f.txt', 'old\n'); g('add', '.'); g('commit', '-qm', 'base');
  g('checkout', '-q', '-b', 'hold'); write('f.txt', 'new\n'); g('commit', '-qam', 'the held change');
  g('checkout', '-q', 'main'); write('f.txt', 'new\n'); g('commit', '-qam', 'fix(BRO-1): ships it');
  assert.equal(landedSameChange('hold', 'BRO-1', 0, dir, 'main'), true);
  const sha = g('rev-parse', 'HEAD').trim();
  // a hand-edited revert message that no longer names BRO-1 still quotes the sha
  write('f.txt', 'old\n'); g('commit', '-qam', 'undo it\n\nThis reverts commit ' + sha + '.');
  assert.equal(landedSameChange('hold', 'BRO-1', 0, dir, 'main'), false);
});

test('landedSameChange: not when the commit names another card, or changes something else', (t) => {
  const named = shippedThenEdited('fix(BRO-2): other card', 'new\n');
  const other = shippedThenEdited('fix(BRO-1): different change', 'different\n');
  t.after(() => { for (const d of [named, other]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  assert.equal(landedSameChange('hold', 'BRO-1', 0, named, 'main'), false);
  assert.equal(landedSameChange('hold', 'BRO-1', 0, other, 'main'), false);
});

test('landedSameChange: BRO-1 does not match BRO-10, an empty id never matches, and commits before sinceSec are ignored', (t) => {
  const dir = shippedThenEdited('fix(BRO-10): ships it', 'new\n');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  assert.equal(landedSameChange('hold', 'BRO-1', 0, dir, 'main'), false);
  assert.equal(landedSameChange('hold', '', 0, dir, 'main'), false);
  assert.equal(landedSameChange('hold', undefined, 0, dir, 'main'), false);
  assert.equal(landedSameChange('hold', 'BRO-10', 0, dir, 'main'), true);
  assert.equal(landedSameChange('hold', 'BRO-10', Math.floor(Date.now() / 1000) + 3600, dir, 'main'), false);
});

test('shallowWindowStart caps the deepening window so the CI job can finish', async () => {
  const { shallowWindowStart, SHALLOW_WINDOW_MAX_SEC } = (await import('node:module')).createRequire(import.meta.url)('../lib/visual-approval.js');
  const now = 2_000_000_000;
  // a recent ask keeps the 6-hours-before window
  assert.equal(shallowWindowStart(now - 3600, now), now - 3600 - 6 * 3600);
  // a 6-day-old ask is capped at the maximum window instead of pulling ~10,000 commits
  assert.equal(shallowWindowStart(now - 6 * 86400, now), now - SHALLOW_WINDOW_MAX_SEC);
  // BRO-10105: blobless deepen, so the cap covers every ask that still deepens (younger than 2 days, plus 6 hours)
  assert.equal(SHALLOW_WINDOW_MAX_SEC, 54 * 3600);
});

// Behavioural guard (REVIEW.md rule 3): run the real voidFacts with a recording git stub and read the fetch calls.
async function fetchCallsFor(sinceAskedAt, settled = true, shallow = true) {
  const { voidFacts } = require('../record-owner-answer.js');
  const calls = [];
  const git = (args) => {
    calls.push(args);
    if (args[0] === 'rev-parse') return shallow ? 'true' : 'false';
    if (args[0] === 'ls-remote') return 'deadbeef\trefs/heads/visual-hold/bro-1';
    if (args[0] === 'merge-base') throw new Error('no merge base');
    return '';
  };
  const issue = {
    identifier: 'BRO-1', createdAt: sinceAskedAt, comments: { nodes: [] },
    description: 'VISUAL-APPROVAL: patch=0123456789abcdef0123456789abcdef01234567 verdict=0123456789abcdef hold=visual-hold/bro-1',
  };
  const facts = await voidFacts(issue, 'yes', { git, changeOnMain: () => settled, landedSameChange: () => false });
  return { calls: calls.filter((a) => a[0] === 'fetch'), facts };
}

// An ask older than the old 16-hour cap but younger than two days (BRO-8863: older asks go to GitHub's compare instead).
const thirtyHoursAgo = () => new Date(Date.now() - 30 * 3600 * 1000).toISOString();

test('the hold is never fetched together with --shallow-since, and main gets the window back to 6 hours before the ask', async () => {
  const { calls, facts } = await fetchCallsFor(thirtyHoursAgo());
  assert.equal(facts.holdSettled, true);
  const withHold = calls.filter((a) => a.some((x) => String(x).includes('refs/heads/visual-hold')));
  assert.ok(withHold.length >= 1, 'the hold is fetched');
  for (const a of withHold) assert.ok(!a.some((x) => String(x).startsWith('--shallow-since')), 'hold fetch has no --shallow-since: ' + a.join(' '));
  assert.ok(withHold.every((a) => a.includes('--depth=20') && a.includes('--filter=blob:none')), 'hold fetch is blobless and reaches a multi-commit branch point');
  const mainFetch = calls.find((a) => a.includes('main') && a.some((x) => String(x).startsWith('--shallow-since')));
  assert.ok(mainFetch, 'main is deepened by --shallow-since');
  const since = Date.parse(String(mainFetch.find((x) => String(x).startsWith('--shallow-since'))).split('=')[1]);
  assert.ok(Math.abs(Date.now() - since - 36 * 3600 * 1000) < 60000, 'a 30-hour-old ask reaches 36 hours back');
});


// Jan 1 2027: git read the old `--since=@1` as "the 1st of this month, now", so older commits vanished and an unrelated
// landing was refused. 2020 commit dates make both log calls fail on any day with that form.
test('landedSameChange with no start time reads commits of any age, and their reverts', (t) => {
  const { dir, g, write } = repo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const saved = process.env.GIT_COMMITTER_DATE;
  process.env.GIT_COMMITTER_DATE = '2020-06-15T00:00:00Z';
  t.after(() => { if (saved === undefined) delete process.env.GIT_COMMITTER_DATE; else process.env.GIT_COMMITTER_DATE = saved; });
  write('f.txt', 'old\n'); g('add', '.'); g('commit', '-qm', 'base');
  g('checkout', '-q', '-b', 'hold'); write('f.txt', 'new\n'); g('commit', '-qam', 'the held change');
  g('checkout', '-q', 'main'); write('f.txt', 'new\n'); g('commit', '-qam', 'fix(BRO-1): ships it');
  for (const none of [0, null, undefined]) assert.equal(landedSameChange('hold', 'BRO-1', none, dir, 'main'), true, String(none));
  const sha = g('rev-parse', 'HEAD').trim();
  write('f.txt', 'old\n'); g('commit', '-qam', 'undo it\n\nThis reverts commit ' + sha + '.');
  assert.equal(landedSameChange('hold', 'BRO-1', 0, dir, 'main'), false);
});
