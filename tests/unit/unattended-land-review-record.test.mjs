// BRO-10270: an unattended worker's review pass must come from the reviewer's own verdict on the exact code.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const rv = require('../../scripts/lib/reviewer-verdict.js');
const { buildBundle } = require('../../scripts/gemini/review-bundle.js');
const repoRoot = path.resolve(import.meta.dirname, '../..');

function scratch() {
  const root = makeTmpDir(after, 'rv-');
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  fs.writeFileSync(path.join(root, 'a.js'), 'const one = 1;\n');
  git('add', '.'); git('commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const commit = (text) => { fs.writeFileSync(path.join(root, 'a.js'), text); git('commit', '-qam', 'change'); };
  commit('const one = 2;\n');
  return { root, git, commit };
}
const answer = (text, extra = {}) => async () => ({ parsed: { text, finishReason: 'STOP', usage: { prompt: 1, output: 1 }, ...extra } });
const run = (root, ask) => rv.runVerdictReview({ root, buildBundle, ask });

test('no verdict, no record; SHIP on the exact code records; an edit or a new commit voids it', async () => {
  const { root, commit } = scratch();
  assert.equal(rv.checkRecordable(root).ok, false);
  await run(root, answer('fine\nVERDICT: SHIP'));
  assert.equal(rv.checkRecordable(root).ok, true);
  fs.writeFileSync(path.join(root, 'a.js'), 'const one = 3;\n');
  assert.equal(rv.checkRecordable(root).ok, false, 'uncommitted edit');
  commit('const one = 3;\n');
  assert.equal(rv.checkRecordable(root).ok, false, 'new tree has no verdict');
});

test('a FIX is final for that code, even if a later run says SHIP; the fixed code can pass', async () => {
  const { root, commit } = scratch();
  await run(root, answer('bug at a.js:1\nVERDICT: FIX'));
  await run(root, answer('VERDICT: SHIP'));
  assert.match(rv.checkRecordable(root).reason, /said FIX/);
  commit('const one = 4;\n');
  await run(root, answer('VERDICT: SHIP'));
  assert.equal(rv.checkRecordable(root).ok, true);
});

test('a FIX survives a ledger commit, and a FIX with trailing words or notes still counts', async () => {
  const { root, git } = scratch();
  assert.equal(rv.parseVerdict('VERDICT: FIX. Two bugs.\nNOT CHECKED: nothing'), 'fix');
  await run(root, answer('VERDICT: FIX'));
  fs.mkdirSync(path.join(root, 'data/audit'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data/audit/x.jsonl'), '{}\n'); // test-data-write-guard-allow: root is a temp scratch repo
  git('add', '.'); git('commit', '-qm', 'ledger');
  await run(root, answer('VERDICT: SHIP'));
  assert.match(rv.checkRecordable(root).reason, /said FIX/);
});

test('BRO-10486: a SHIP survives the spend rows the record step commits, and nothing else, not even a moved line', async () => {
  const LEDGER = 'data/audit/llm-session-usage.jsonl';
  const { root, git, commit } = scratch();
  const spend = (rows) => { fs.mkdirSync(path.join(root, 'data/audit'), { recursive: true }); fs.appendFileSync(path.join(root, LEDGER), rows); git('add', LEDGER); git('commit', '-q', '--amend', '--no-edit'); }; // test-data-write-guard-allow: root is a temp scratch repo
  commit('const one = 2;\nconst two = 2;\nconst three = 3;\n');
  await run(root, answer('VERDICT: SHIP'));
  const row = JSON.stringify({ ts: 't', provider: 'gemini', kind: 'session', costUsd: 0.1, runId: null }) + '\n';
  spend(row);
  assert.equal(rv.checkRecordable(root).ok, true, 'only spend rows were added');
  spend('free text about a reader\n');
  assert.equal(rv.checkRecordable(root).ok, false, 'anything that is not a spend row was never reviewed');
  fs.writeFileSync(path.join(root, LEDGER), row); // test-data-write-guard-allow: root is a temp scratch repo
  git('commit', '-qa', '--amend', '--no-edit');
  assert.equal(rv.checkRecordable(root).ok, true);
  fs.writeFileSync(path.join(root, 'b.js'), 'x\n'); git('add', 'b.js'); git('commit', '-qm', 'more');
  assert.equal(rv.checkRecordable(root).ok, false, 'a new file is not covered');

  assert.equal(rv.onlySpendRowsAdded(`@@ -1 +0,0 @@\n-${row}`), false, 'a removed row');

  const m = scratch();
  m.commit('a();\nb();\nc();\n');
  await run(m.root, answer('VERDICT: SHIP'));
  m.commit('b();\nc();\na();\n');
  assert.equal(rv.checkRecordable(m.root).ok, false, 'the same lines in another order are other code');

  const f = scratch();
  await run(f.root, answer('bug\nVERDICT: FIX'));
  fs.mkdirSync(path.join(f.root, 'data/audit'), { recursive: true });
  fs.writeFileSync(path.join(f.root, LEDGER), '{"kind":"session","provider":"gemini"}\n'); // test-data-write-guard-allow: root is a temp scratch repo
  f.git('add', '.'); f.git('commit', '-qm', 'ledger');
  assert.match(rv.checkRecordable(f.root).reason, /said FIX/, 'and a FIX survives it too');
});

test('only an exact final line of a complete answer is a verdict', async () => {
  assert.equal(rv.parseVerdict('VERDICT: SHIP\nbut actually there is a bug'), 'none');
  assert.equal(rv.parseVerdict('I would say VERDICT: SHIP'), 'none');
  assert.equal(rv.parseVerdict('**`VERDICT: FIX`**'), 'fix');
  const { root } = scratch();
  await run(root, answer('VERDICT: SHIP', { finishReason: 'MAX_TOKENS' }));
  assert.equal(rv.checkRecordable(root).ok, false);
});

test('the reviewer sees the whole committed diff, refuses a dirty tree, and a tree that moves under it', async () => {
  const { root } = scratch();
  let sent = '';
  await run(root, async (t) => { sent = t; return answer('VERDICT: SHIP')(); });
  assert.match(sent, /-const one = 1;\n\+const one = 2;/);
  const moved = await run(root, async () => { fs.writeFileSync(path.join(root, 'a.js'), 'x\n'); return answer('VERDICT: SHIP')(); });
  assert.match(moved.fail, /changed while/);
  assert.match((await run(root, answer('VERDICT: SHIP'))).fail, /uncommitted/);
});

test('--record --from-reviewer refuses without a verdict; plain coverage checks still run first', () => {
  // A transcript whose ship-check has no reviewers: --from-reviewer must not stand in for them.
  const t = path.join(makeTmpDir(after, 'rv-t-'), 't.jsonl');
  fs.writeFileSync(t, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 's', name: 'Skill', input: { skill: 'ship-check' } }] } }) + '\n');
  const r = spawnSync('node', ['scripts/lib/review-coverage.mjs', '--record', '--from-reviewer', `--transcript=${t}`], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /Missing:/);
  const src = fs.readFileSync(path.join(repoRoot, 'scripts/lib/review-coverage.mjs'), 'utf8');
  const gate = src.indexOf('.recordGate({');
  assert.ok(gate > 0 && gate < src.indexOf('stampReceipt({ cwd: process.cwd()') && gate < src.indexOf('recordVerdict({ repoRoot'), 'verdict check sits before the pass is written');
});

test('the record gate: a FIX blocks a plain --record too; --from-reviewer needs a SHIP and survives null evidence', async () => {
  const { root, commit } = scratch();
  const gate = (fromReviewer, evidence = null) => rv.recordGate({ root, cwdRoot: root, fromReviewer, evidence });
  assert.equal(gate(false).ok, true);
  assert.equal(gate(true).ok, false);
  await run(root, answer('VERDICT: SHIP'));
  assert.deepEqual(gate(true).evidence.checks, ['reviewer-verdict ship']);
  assert.deepEqual(gate(true, { checks: ['claude'] }).evidence.checks, ['claude', 'reviewer-verdict ship']);
  assert.equal(rv.recordGate({ root, cwdRoot: os.tmpdir(), fromReviewer: true }).ok, false);
  commit('const one = 5;\n');
  await run(root, answer('VERDICT: FIX'));
  assert.equal(gate(false).ok, false);
});

test('a FIX is read under a long trailing list, a heading, or a cut answer, and is shown to the next review', async () => {
  assert.equal(rv.parseVerdict('## VERDICT: FIX\nNOT CHECKED:\n' + '- x\n'.repeat(12)), 'fix');
  const { root, commit } = scratch();
  await run(root, answer('boom at a.js:1\nVERDICT: FIX', { finishReason: 'MAX_TOKENS' }));
  assert.match(rv.checkRecordable(root).reason, /said FIX/);
  commit('const one = 2; \n');
  let sent = '';
  await run(root, async (t) => { sent = t; return answer('VERDICT: SHIP')(); });
  assert.match(sent, /EARLIER FINDINGS ===\nboom at a.js:1/);
});
