// BRO-8801: a visual hold that shipped as rebased commits (content on main, not an ancestor) can be recorded as
// answered, by --choice void or --choice approve, while its hold branch still exists (cloud cannot delete it).
// approve is recorded as a Void, never as Approved, so the lander cannot ship the hold again.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const va = require('./lib/visual-approval.js');
const roa = require('./record-owner-answer.js');

const ID = 'BRO-825';
const HOLD = 'visual-hold/bro-825';
const issueFor = (patch) => ({
  identifier: ID, title: 't', labels: { nodes: [] }, createdAt: '2020-01-01T00:00:00Z', comments: { nodes: [] },
  description: va.buildBlock({ what: 'x', patch, verdict: 'b'.repeat(16), hold: HOLD, evidence: [{ label: 'Home', url: 'https://raw.githubusercontent.com/o/r/' + 'c'.repeat(40) + '/h.png' }], summary: 'ok' }),
});
const issue = issueFor('a'.repeat(40));

function setup({ landed, laterFix, holdCommits = [['src/page.tsx', 'a\nb\nGOLD\nd\ne\n']], landedCommits = null }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roa8801-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };
  g('init', '-q', '-b', 'main');
  w('src/page.tsx', 'a\nb\nc\nd\ne\n'); g('add', '-A'); g('commit', '-qm', 'base');
  g('checkout', '-qb', 'hold');
  for (const [f, c] of holdCommits) { w(f, c); g('add', '-A'); g('commit', '-qm', `hold ${f}`); }
  g('checkout', '-q', 'main');
  w('other.js', '1\n'); g('add', '-A'); g('commit', '-qm', 'unrelated');
  for (const [f, c] of (landedCommits || (landed ? [holdCommits[holdCommits.length - 1]] : []))) { w(f, c); g('add', '-A'); g('commit', '-qm', `BRO-825: ${f} (rebased copy)`); }
  if (laterFix) { w('src/page.tsx', 'a\nb\nGOLD\nd\nLATER\n'); g('commit', '-qam', 'later fix'); }
  g('update-ref', 'refs/remotes/origin/main', 'main');
  g('update-ref', `refs/remotes/origin/${HOLD}`, 'hold');
  const deps = {
    git: (a) => g(...a),
    netGit: async (a) => (a[0] === 'ls-remote' ? `abc\trefs/heads/${HOLD}` : ''),
    changeOnMain: (ref, _cwd, base, o) => va.changeOnMain(ref, dir, base, o),
    landedSameChange: (ref, id, since, cwd, main, o) => va.landedSameChange(ref, id, since, dir, main, o),
    cwd: dir,
  };
  return { dir, g, deps, issue: issueFor(va.patchId('main', 'hold', dir)) };
}
const clean = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });

for (const [name, opts] of [['rebased copy on main', { landed: true }], ['rebased copy plus a later fix in the same file', { landed: true, laterFix: true }]]) {
  for (const choice of ['void', 'approve']) {
    test(`${choice} is recorded (as void) when the hold shipped as rebased commits: ${name}`, async (t) => {
      const { dir, g, deps, issue } = setup(opts);
      t.after(() => clean(dir));
      assert.throws(() => g('merge-base', '--is-ancestor', 'hold', 'main'), 'the hold is not an ancestor of main');
      const r = await roa.decide(issue, choice, choice === 'approve' ? 'Approved' : 'Void', deps);
      assert.equal(r.error, undefined);
      assert.equal(r.choiceKey, 'void', 'never recorded as an Approved marker');
      assert.ok(g('rev-parse', '--verify', `refs/remotes/origin/${HOLD}`), 'the hold branch is left in place');
    });
  }
}

for (const choice of ['void', 'approve']) {
  test(`${choice} is refused while the hold is not on main`, async (t) => {
    const { dir, deps } = setup({ landed: false });
    t.after(() => clean(dir));
    const r = await roa.decide(issue, choice, 'Approved', deps);
    assert.match(r.error, /is not on main/, 'the refusal says why, for approve as for void');
    assert.equal(r.choiceKey, undefined);
  });
}

test('approve with a gone hold is always refused (only a Void may use the weak card-named-on-main proof)', async () => {
  const gone = (log) => ({ git: (a) => (a[0] === 'log' ? log : ''), netGit: async () => '', changeOnMain: () => { throw new Error('not reached'); } });
  for (const log of ['BRO-1: other\n', 'BRO-825: test only\n', 'BRO-8250: other card\n']) {
    const r = await roa.decide(issue, 'approve', 'Approved', gone(log));
    assert.match(r.error, /is gone and nothing for BRO-825 is on main/, 'approve gets the gone-hold guidance');
    assert.equal(r.choiceKey, undefined);
  }
  assert.equal((await roa.decide(issue, 'void', 'Void', gone('BRO-825: gold\n'))).choiceKey, 'void', 'Void keeps its existing proof');
});

test('approve never uses the tip-only no-base proof', async () => {
  let seen;
  const deps = { git: () => '', netGit: async (a) => (a[0] === 'ls-remote' ? 'abc\trefs/heads/' + HOLD : ''), changeOnMain: (_r, _c, _b, o) => { seen = o; return true; }, landedSameChange: () => false };
  await roa.decide(issue, 'approve', 'Approved', deps);
  assert.equal(seen.allowNoBase, false);
  await roa.decide(issue, 'void', 'Void', deps);
  assert.equal(seen.allowNoBase, true);
});

test('approve with unknown facts (CI) keeps the old refusal', () => {
  assert.match(roa.resolveDecision(issue, 'approve', {}).error, /holds a visual change/);
});

test('approve on a non-visual card is unchanged: it reaches the normal decision lookup', async () => {
  const plain = { ...issue, description: 'no question here' };
  const r = await roa.decide(plain, 'approve', 'Approved', {});
  assert.match(r.error, /no open DECISION NEEDED/);
});

test('a git failure is a refusal for approve as for void', async () => {
  const r = await roa.decide(issue, 'approve', 'Approved', { git: () => { throw new Error('boom'); }, netGit: async () => { throw new Error('net down'); } });
  assert.match(r.error, /could not check the held change/);
});

// BRO-9061: the second proof (landed as its own commit, edited since) judges the hold's WHOLE range, bound to the signed patch.
const TWO = [['src/page.tsx', 'a\nb\nGOLD\nd\ne\n'], ['src/other.tsx', 'x\nNEW\n']];
for (const choice of ['void', 'approve']) {
  test(`${choice} is refused for a two-commit hold when only its last commit landed (and was edited since)`, async (t) => {
    const { dir, deps, issue } = setup({ holdCommits: TWO, landedCommits: [['src/other.tsx', 'x\nNEW\n']], laterFix: false });
    t.after(() => clean(dir));
    // later edit of the landed lines so the plain reverse-apply cannot say yes either
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'noop']);
    fs.writeFileSync(path.join(dir, 'src/other.tsx'), 'x\nNEW\nLATER\n');
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'later']);
    execFileSync('git', ['-C', dir, 'update-ref', 'refs/remotes/origin/main', 'main']);
    const r = await roa.decide(issue, choice, 'Approved', deps);
    assert.match(r.error, /is not on main/);
  });
  test(`${choice} is recorded for a two-commit hold when the whole range landed as one commit and was edited since`, async (t) => {
    const { dir, deps, issue } = setup({ holdCommits: TWO, landedCommits: [] });
    t.after(() => clean(dir));
    const w = (f, c) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); };
    const g = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
    for (const [f, c] of TWO) w(f, c);
    g('add', '-A'); g('commit', '-qm', 'BRO-825: both files, one commit');
    w('src/other.tsx', 'x\nNEW\nLATER\n'); g('commit', '-qam', 'later');
    g('update-ref', 'refs/remotes/origin/main', 'main');
    const r = await roa.decide(issue, choice, 'Approved', deps);
    assert.equal(r.error, undefined);
    assert.equal(r.choiceKey, 'void');
  });
}

test('a hold that no longer matches the card\'s signed patch gets no second proof', async (t) => {
  const { dir, deps } = setup({ landed: true, laterFix: true });
  t.after(() => clean(dir));
  const r = await roa.decide(issueFor('f'.repeat(40)), 'void', 'Void', deps);
  assert.match(r.error, /is not on main/);
});

test('no merge base: the tip is judged only when it IS the signed patch (multi-commit holds are refused)', async (t) => {
  const mk = (holdCommits, landed) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roa9061-'));
    t.after(() => clean(dir));
    const g = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
    const w = (f, c) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); };
    g('init', '-q', '-b', 'main'); w('src/page.tsx', 'a\nb\n'); g('add', '-A'); g('commit', '-qm', 'main base');
    g('checkout', '-q', '--orphan', 'hold'); g('commit', '-qm', 'unrelated root', '--allow-empty'); g('add', '-A'); g('commit', '-qm', 'files', '--allow-empty');
    // an unrelated history: the hold shares no commit with main
    for (const [f, c] of holdCommits) { w(f, c); g('add', '-A'); g('commit', '-qm', `hold ${f}`); }
    const tipPatch = va.patchId('hold~1', 'hold', dir);
    g('checkout', '-q', 'main');
    for (const [f, c] of landed) { w(f, c); g('add', '-A'); g('commit', '-qm', `BRO-825: ${f}`); }
    w('src/page.tsx', 'a\nb\nLATER\n'); g('commit', '-qam', 'later');
    return { dir, tipPatch };
  };
  const single = mk([['src/new.tsx', 'n\n']], [['src/new.tsx', 'n\n']]);
  assert.equal(va.landedSameChange('hold', 'BRO-825', 0, single.dir, 'main', { signedPatch: single.tipPatch }), true, 'single-commit hold whose tip is the signed patch');
  assert.equal(va.landedSameChange('hold', 'BRO-825', 0, single.dir, 'main', {}), false, 'no signed patch: no proof');
  const multi = mk([['src/a.tsx', 'a\n'], ['src/new.tsx', 'n\n']], [['src/new.tsx', 'n\n']]);
  assert.equal(va.landedSameChange('hold', 'BRO-825', 0, multi.dir, 'main', { signedPatch: 'e'.repeat(40) }), false, 'whole signed patch is not the tip: refused');
});

test('holdBoundToSignedPatch (real): true for the signed patch, false for another, null with no merge base', (t) => {
  const { dir, deps, issue } = setup({ landed: true });
  t.after(() => clean(dir));
  const real = va.patchId('origin/main', `origin/${HOLD}`, dir);
  assert.equal(roa.holdBoundToSignedPatch(`origin/${HOLD}`, real, deps), true);
  assert.equal(roa.holdBoundToSignedPatch(`origin/${HOLD}`, 'f'.repeat(40), deps), false);
  assert.equal(roa.holdBoundToSignedPatch(`origin/${HOLD}`, null, deps), false);
});

// BRO-9330: a tag-only ask (the visual gate's awaiting-owner screenshot post) had no answer path, so a chat yes left it
// on the Call Sheet and in the decision email (BRO-9315).
test('a Void on a tag-only awaiting-owner ask closes the tag instead of being refused', async () => {
  const { resolveDecision } = await import('./record-owner-answer.js').then((m) => m.default || m);
  const issue = { identifier: 'BRO-1', description: 'Work notes, no question.', labels: { nodes: [{ name: 'awaiting-owner' }] },
    comments: { nodes: [{ body: 'Waiting on your approval: 10 visual-qa crops attached above.' }] } };
  assert.deepEqual(resolveDecision(issue, 'void'), { labelOnly: true, choiceKey: 'void' });
  // A tag with no visual-gate post is some other owner hold: a Void must not close it.
  assert.match(resolveDecision({ ...issue, comments: { nodes: [] } }, 'void').error, /void is only for/);
  // approve keeps the signed record path (CI), as before.
  assert.equal(resolveDecision(issue, 'approve').choiceKey, 'approve');
  const untagged = { ...issue, labels: { nodes: [] } };
  assert.match(resolveDecision(untagged, 'void').error, /void is only for/);
  const asking = { ...issue, description: 'DECISION NEEDED: ship it?\n- A) yes\n- B) no' };
  assert.notDeepEqual(resolveDecision(asking, 'void'), { labelOnly: true, choiceKey: 'void' });
});

test('clearLabelOnlyAsk comments first, then drops only the awaiting-owner tag', async () => {
  const { clearLabelOnlyAsk } = await import('./record-owner-answer.js').then((m) => m.default || m);
  const calls = [];
  let labels = [{ id: 'L1', name: 'awaiting-owner' }, { id: 'L2', name: 'web' }];
  const comments = [];
  let reads = 0;
  const client = {
    graphql: async () => {
      // A label added by someone else between the first read and the write must survive.
      if (++reads === 2) labels = [...labels, { id: 'L3', name: 'added-meanwhile' }];
      return { issue: { id: 'uuid-1', labels: { nodes: labels }, comments: { nodes: comments.map((body) => ({ body })) } } };
    },
    createComment: async (id, body) => { calls.push(['comment', id, body]); comments.push(body); },
    updateIssue: async (id, input) => calls.push(['update', id, input]),
  };
  const out = await clearLabelOnlyAsk({ id: 'BRO-1', choice: 'void', text: 'Looks great', via: 'a project thread' }, client);
  assert.equal(out.status, 'cleared');
  assert.equal(calls[0][0], 'comment');
  assert.match(calls[0][2], /^OWNER ANSWER: answered \("Looks great"\)/);
  assert.deepEqual(calls[1], ['update', 'uuid-1', { labelIds: ['L2', 'L3'] }]);
  // A retry while the tag is still there (the update failed) posts no second comment.
  labels = [{ id: 'L1', name: 'awaiting-owner' }]; reads = 10; calls.length = 0;
  await clearLabelOnlyAsk({ id: 'BRO-1', choice: 'void', text: 'Looks great', via: 'a project thread' }, client);
  assert.deepEqual(calls.map((c) => c[0]), ['update']);
  // Tag already gone: nothing to do.
  labels = []; calls.length = 0;
  assert.equal((await clearLabelOnlyAsk({ id: 'BRO-1', choice: 'void', text: '', via: 'x' }, client)).status, 'answered');
  assert.equal(calls.length, 0);
  calls.push(['comment', 'uuid-1', comments[0]]);
  // The comment is one every owner surface reads as closing the ask.
  const { commentClearsOwnerGate } = await import('./lib/headless-dispatchability.js').then((m) => m.default || m);
  assert.equal(commentClearsOwnerGate(['Waiting on your approval: crops', calls[0][2]], 'Work notes'), true);
});
