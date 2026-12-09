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
const issue = {
  identifier: ID, title: 't', labels: { nodes: [] }, createdAt: '2020-01-01T00:00:00Z', comments: { nodes: [] },
  description: va.buildBlock({ what: 'x', patch: 'a'.repeat(40), verdict: 'b'.repeat(16), hold: HOLD, evidence: [{ label: 'Home', url: 'https://raw.githubusercontent.com/o/r/' + 'c'.repeat(40) + '/h.png' }], summary: 'ok' }),
};

function setup({ landed, laterFix }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roa8801-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };
  g('init', '-q', '-b', 'main');
  w('src/page.tsx', 'a\nb\nc\nd\ne\n'); g('add', '-A'); g('commit', '-qm', 'base');
  g('checkout', '-qb', 'hold');
  w('src/page.tsx', 'a\nb\nGOLD\nd\ne\n'); g('commit', '-qam', 'gold');
  g('checkout', '-q', 'main');
  w('other.js', '1\n'); g('add', '-A'); g('commit', '-qm', 'unrelated');
  if (landed) { w('src/page.tsx', 'a\nb\nGOLD\nd\ne\n'); g('commit', '-qam', 'BRO-825: gold (rebased copy)'); }
  if (laterFix) { w('src/page.tsx', 'a\nb\nGOLD\nd\nLATER\n'); g('commit', '-qam', 'later fix'); }
  g('update-ref', 'refs/remotes/origin/main', 'main');
  g('update-ref', `refs/remotes/origin/${HOLD}`, 'hold');
  const deps = {
    git: (a) => g(...a),
    netGit: async (a) => (a[0] === 'ls-remote' ? `abc\trefs/heads/${HOLD}` : ''),
    changeOnMain: (ref, _cwd, base, o) => va.changeOnMain(ref, dir, base, o),
    landedSameChange: (ref, id, since) => va.landedSameChange(ref, id, since, dir),
  };
  return { dir, g, deps };
}
const clean = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });

for (const [name, opts] of [['rebased copy on main', { landed: true }], ['rebased copy plus a later fix in the same file', { landed: true, laterFix: true }]]) {
  for (const choice of ['void', 'approve']) {
    test(`${choice} is recorded (as void) when the hold shipped as rebased commits: ${name}`, async (t) => {
      const { dir, g, deps } = setup(opts);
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
