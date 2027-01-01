// BRO-10454: the Codex runner read "what have I landed" from the local git history. A cloud container's clone is shallow,
// so finished cards were never closed (BRO-10321 sat In Progress 16 h after its change was live, BRO-10075 37 h).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const H = require('../../scripts/lib/codex-landed-history.js');
const RUNNER = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts/codex/daily-runner.js'), 'utf8');

/** A real main with three commits, and a depth-1 clone of it: what a cloud container starts with. */
function clones(t) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-landed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const run = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const src = join(dir, 'src');
  execFileSync('git', ['init', '-q', '-b', 'main', src]);
  const commit = (name, email, subject, file) => {
    writeFileSync(join(src, file), subject);
    run(src, 'add', file);
    run(src, '-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit', '-q', '-m', subject);
  };
  commit('github-actions[bot]', 'bot@example.com', 'fix(data): Execute approved fix bro-10', 'plan.json');
  commit(H.RUNNER_AUTHOR, H.RUNNER_EMAIL, 'fix(BRO-10): first', 'a');
  commit('Claude', 'noreply@anthropic.com', 'fix(BRO-20): not the runner', 'b');
  const clone = (name, ...extra) => { execFileSync('git', ['clone', '-q', ...extra, `file://${src}`, join(dir, name)], { stdio: 'ignore' }); return (args) => run(join(dir, name), ...args); };
  return { shallow: clone('shallow', '--depth=1'), full: clone('full') };
}
const since = Date.now() - 3600_000;
const now = () => new Date().toISOString();
const ghOk = (rows) => () => ({ code: 0, stdout: typeof rows === 'string' ? rows : JSON.stringify(rows) });
const ghNever = () => { throw new Error('GitHub must not be asked with the full history here'); };

test('a shallow clone asks GitHub, so a landing it cannot see locally is found', (t) => {
  const { shallow } = clones(t);
  assert.equal(shallow(['log', 'origin/main', `--author=${H.RUNNER_AUTHOR}`, '--format=%s']).trim(), '', 'the local history really is blind here');
  const r = H.runnerCommitsSince(since, { git: shallow, gh: ghOk([[now(), 'fix(BRO-10): first']]), repo: 'o/r' });
  assert.equal(r.complete, true);
  assert.deepEqual(H.landedIds(r.commits), ['BRO-10']);
});

test('a full clone answers by itself', (t) => {
  const { full } = clones(t);
  const r = H.runnerCommitsSince(since, { git: full, gh: ghNever, repo: 'o/r' });
  assert.equal(r.complete, true);
  assert.deepEqual(H.landedIds(r.commits), ['BRO-10']);
  assert.ok(r.commits[0].at >= since);
});

test('GitHub failing in a shallow clone is "unknown", never "nothing landed"', (t) => {
  const { shallow } = clones(t);
  for (const gh of [() => ({ code: 1, stdout: '' }), ghOk('not json'), ghOk('{"message":"rate limited"}')]) {
    assert.equal(H.runnerCommitsSince(since, { git: shallow, gh, repo: 'o/r' }).complete, false);
  }
});

test('pages past the first hundred commits', () => {
  const git = (a) => (a[0] === 'rev-parse' ? 'true\n' : '');
  const pages = [Array.from({ length: 100 }, (_, i) => [now(), `fix(BRO-${i}): x`]), [[now(), 'fix(BRO-900): last']]];
  const gh = (a) => ({ code: 0, stdout: JSON.stringify(pages[Number(a.find((x) => /^page=/.test(x)).slice(5)) - 1]) });
  const r = H.runnerCommitsSince(since, { git, gh, repo: 'o/r' });
  assert.equal(r.complete, true);
  assert.equal(H.landedIds(r.commits).length, 101);
});

test('a landing from before the current claim does not settle the card', () => {
  const commits = [{ at: 1000, subject: 'fix(BRO-10): first try' }, { at: 1000, subject: 'fix(BRO-101): another card' }];
  assert.equal(H.landedAfter(commits, 'BRO-10', 1000), true);
  assert.equal(H.landedAfter(commits, 'BRO-10', 2000), false); // reopened, second landing not on main
  assert.equal(H.landedAfter(commits, 'BRO-1', 0), false);
});

test('a landing that outlasted its run is settled, unless someone claimed the card since', () => {
  const note = { body: '## Codex runner: landing did not finish (wait-for-land exit 2)\n\n...' };
  const claim = { body: 'Claimed by https://claude.ai/code/session_x at 2026-12-31T10:10:00Z' };
  assert.equal(H.awaitsReconcile([note, claim]).settle, true);           // BRO-10321
  assert.equal(H.awaitsReconcile([{ body: 'a passing remark' }, note]).settle, true);
  assert.equal(H.awaitsReconcile([claim, note]).settle, false);          // BRO-10367: a session took it over
  assert.equal(H.awaitsReconcile([{ body: 'Dispatched to a worker' }, note]).settle, false);
  assert.equal(H.awaitsReconcile([{ body: '## Codex runner: landed' }, note]).settle, false);
  assert.equal(H.awaitsReconcile([]).settle, false);
  assert.equal(H.awaitsReconcile(undefined).settle, false);
});

test('the runner never reads its own landings from the local log alone', () => {
  // The one other reader of a log by date is the 24 h count, behind the shallow check.
  const reads = RUNNER.split('\n').filter((l) => /\['log', 'origin\/main'/.test(l) && /--since|--author/.test(l));
  assert.equal(reads.length, 1, reads.join('\n'));
  const counter = RUNNER.slice(0, RUNNER.indexOf(reads[0])).split(/\n(?:async )?function /).pop();
  assert.match(counter, /LH\.isShallow\(historyIo\.git\)/);
  for (const fn of ['landedOnMain', 'reconcileLanded']) {
    const body = RUNNER.slice(RUNNER.indexOf(`function ${fn}(`)).split('\n}\n')[0];
    assert.match(body, /LH\.runnerCommitsSince\(/, fn);
  }
});

test('an earlier run\'s card with a data-fix plan is left to the lane with the full history', async () => {
  // git names the wrong last commit for the plan file in a shallow clone, so "was it applied" cannot be told there.
  const DF = require('../../scripts/lib/codex-data-fixes.js');
  const run = async ({ shallow = true, plans = 'data/pending-fixes/bro-10.json\n', lsFails = false, commentOk = true, note = '' } = {}) => {
    const calls = []; const said = [];
    const git = (a) => {
      calls.push(a[0]);
      if (a[0] === 'rev-parse') return `${shallow}\n`;
      if (a[0] === 'ls-tree') { if (lsFails) throw new Error('bad object'); return plans; }
      return '';
    };
    const r = await H.deferPlanCard('BRO-10', { git, log() {}, note, heading: '## H', cardPlanFiles: DF.cardPlanFiles, comment: async (b) => { said.push(b); return commentOk; } });
    return { r, calls, said };
  };
  const ok = await run();
  assert.equal(ok.r, 'deferred');
  assert.ok(ok.said[0].startsWith('## H'));
  assert.ok(ok.calls.indexOf('fetch') > 0 && ok.calls.indexOf('fetch') < ok.calls.indexOf('ls-tree'), 'a landing GitHub named may not be fetched yet');
  assert.equal((await run({ shallow: false })).r, 'no');
  assert.equal((await run({ plans: 'data/pending-fixes/bro-101.json\n' })).r, 'no');
  assert.equal((await run({ note: '## H again' })).said.length, 0);
  assert.equal((await run({ lsFails: true })).r, 'unknown');
  assert.equal((await run({ commentOk: false })).r, 'unknown'); // without the note no lane would ever pick it up
  for (const name of ['reconcileLanded', 'recoverOrphans']) {
    const body = RUNNER.slice(RUNNER.indexOf(`async function ${name}(`)).split('\n}\n')[0];
    assert.ok(body.indexOf('deferPlanCard(') > 0 && body.indexOf('deferPlanCard(') < body.indexOf('settleLanded('), name);
  }
  const recon = RUNNER.slice(RUNNER.indexOf('async function reconcileLanded(')).split('\n}\n')[0];
  assert.ok(recon.indexOf('LH.landedAfter(') > 0 && recon.indexOf('LH.landedAfter(') < recon.indexOf('settleLanded('));
});
