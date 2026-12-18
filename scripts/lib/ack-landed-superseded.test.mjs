/**
 * BRO-9537: ack-landed --superseded-by. Real git fixtures (throwaway repo with a
 * real refs/remotes/origin/main) + the real decideSuperseded. The abuse cases
 * matter most: an unrelated later edit to a tip file must NOT supersede it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const core = require('./ack-landed-core.js');
const { computeSupersededEvidence } = require('./ack-landed-superseded.js');

const lines = (n, over = {}) => Array.from({ length: n }, (_, i) => over[i + 1] ?? `line ${i + 1}`).join('\n') + '\n';

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ack-sup-'));
  const git = (...a) => execFileSync('git', a, {
    cwd: dir, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();
  const write = (f, body) => fs.writeFileSync(path.join(dir, f), body);
  const commit = (msg, date = '2026-12-17T12:00:00Z') => {
    git('add', '-A');
    execFileSync('git', ['commit', '-q', '-m', msg], { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  write('f.txt', lines(30));
  write('g.txt', lines(30));
  const base = commit('base');
  const publish = () => git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'main'));
  return { dir, git, write, commit, base, publish, cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) };
}

// Job tip rewrites line 1 of f.txt; main later rewrites line 1 differently.
function scenario({ mainEdit = { 1: 'MAIN marker' }, mainFile = 'f.txt', tipExtra } = {}) {
  const r = makeRepo();
  r.git('checkout', '-q', '-b', 'job');
  r.write('f.txt', lines(30, { 1: 'JOB marker' }));
  if (tipExtra) r.write(tipExtra.file, tipExtra.body);
  r.tip = r.commit('BRO-9533: marker', '2026-12-17T12:10:00Z');
  r.git('checkout', '-q', 'main');
  r.write(mainFile, lines(30, mainEdit));
  r.sup = r.commit('BRO-9534: own marker', '2026-12-17T13:00:00Z');
  r.publish();
  return r;
}

test('accept: later main commit rewrote the tip\'s lines → superseded with evidence', () => {
  const r = scenario();
  try {
    const ev = computeSupersededEvidence(r.tip, r.sup, { cwd: r.dir });
    assert.equal(ev.ok, true, ev.error);
    assert.deepEqual(ev.conflictFiles, ['f.txt']);
    assert.ok(ev.tipPatchId);
  } finally { r.cleanup(); }
});

test('refuse: unrelated later edit to a tip file does NOT supersede (tip change still applies cleanly)', () => {
  const r = scenario({ mainEdit: { 20: 'unrelated far edit' } });
  try {
    const ev = computeSupersededEvidence(r.tip, r.sup, { cwd: r.dir });
    assert.equal(ev.ok, false);
    assert.match(ev.error, /merges cleanly/);
  } finally { r.cleanup(); }
});

test('refuse: tip already on origin/main', () => {
  const r = scenario();
  try {
    r.git('update-ref', 'refs/remotes/origin/main', r.tip);
    const ev = computeSupersededEvidence(r.tip, r.sup, { cwd: r.dir });
    assert.equal(ev.ok, false);
    assert.match(ev.error, /already on/);
  } finally { r.cleanup(); }
});

test('refuse: tip has a patch twin on main (rebase-landed → normal ack)', () => {
  const r = makeRepo();
  try {
    r.git('checkout', '-q', '-b', 'job');
    r.write('f.txt', lines(30, { 1: 'JOB marker' }));
    r.tip = r.commit('BRO-9533: marker', '2026-12-17T12:10:00Z');
    r.git('checkout', '-q', 'main');
    r.write('g.txt', lines(30, { 5: 'drift' }));
    r.commit('drift', '2026-12-17T12:20:00Z');
    r.git('cherry-pick', r.tip);
    r.sup = r.git('rev-parse', 'HEAD');
    r.publish();
    const ev = computeSupersededEvidence(r.tip, r.sup, { cwd: r.dir });
    assert.equal(ev.ok, false);
    assert.match(ev.error, /patch twin|EVERY job commit/);
  } finally { r.cleanup(); }
});

test('refuse: a second job commit is not on main', () => {
  const r = makeRepo();
  try {
    r.git('checkout', '-q', '-b', 'job');
    r.write('g.txt', lines(30, { 3: 'job extra' }));
    r.commit('BRO-9533: extra', '2026-12-17T12:05:00Z');
    r.write('f.txt', lines(30, { 1: 'JOB marker' }));
    r.tip = r.commit('BRO-9533: marker', '2026-12-17T12:10:00Z');
    r.git('checkout', '-q', 'main');
    r.write('f.txt', lines(30, { 1: 'MAIN marker' }));
    r.sup = r.commit('BRO-9534: own', '2026-12-17T13:00:00Z');
    r.publish();
    const ev = computeSupersededEvidence(r.tip, r.sup, { cwd: r.dir });
    assert.equal(ev.ok, false);
    assert.match(ev.error, /EVERY job commit/);
  } finally { r.cleanup(); }
});

test('refuse: a tip file that would still apply cleanly is unlanded work', () => {
  const r = scenario({ tipExtra: { file: 'g.txt', body: lines(30, { 2: 'job-only change' }) } });
  try {
    const ev = computeSupersededEvidence(r.tip, r.sup, { cwd: r.dir });
    assert.equal(ev.ok, false);
    assert.match(ev.error, /g\.txt.*unlanded/);
  } finally { r.cleanup(); }
});

test('refuse: superseding sha does not touch a conflicting file / not on main / tip missing / merge tip', () => {
  const r = scenario();
  try {
    r.git('checkout', '-q', 'main');
    r.write('g.txt', lines(30, { 9: 'other' }));
    const other = r.commit('BRO-9534: other', '2026-12-17T14:00:00Z');
    r.publish();
    let ev = computeSupersededEvidence(r.tip, other, { cwd: r.dir });
    assert.equal(ev.ok, false);
    assert.match(ev.error, /touching a conflicting file/);
    ev = computeSupersededEvidence(r.tip, r.tip, { cwd: r.dir });
    assert.equal(ev.ok, false); // tip itself is not an ancestor of main
    ev = computeSupersededEvidence('0'.repeat(40), r.sup, { cwd: r.dir });
    assert.equal(ev.ok, false);
    assert.match(ev.error, /not a commit/);
    r.git('checkout', '-q', 'job');
    r.git('merge', '-q', '--no-ff', '--no-edit', '-X', 'ours', 'main');
    const mergeTip = r.git('rev-parse', 'HEAD');
    ev = computeSupersededEvidence(mergeTip, r.sup, { cwd: r.dir });
    assert.equal(ev.ok, false);
  } finally { r.cleanup(); }
});

test('refuse: same file, one hunk conflicts and a second hunk would still apply cleanly (both reviewers\' P1)', () => {
  const r = makeRepo();
  try {
    r.git('checkout', '-q', '-b', 'job');
    r.write('f.txt', lines(30, { 1: 'JOB marker', 25: 'JOB far change' }));
    r.tip = r.commit('BRO-9533: two hunks', '2026-12-17T12:10:00Z');
    r.git('checkout', '-q', 'main');
    r.write('f.txt', lines(30, { 1: 'MAIN marker' }));
    r.sup = r.commit('BRO-9534: own', '2026-12-17T13:00:00Z');
    r.publish();
    const ev = computeSupersededEvidence(r.tip, r.sup, { cwd: r.dir });
    assert.equal(ev.ok, false);
    assert.match(ev.error, /non-conflicting hunk/);
  } finally { r.cleanup(); }
});

test('accept: two hunks where main already has the second one verbatim and rewrote the first', () => {
  const r = makeRepo();
  try {
    r.git('checkout', '-q', '-b', 'job');
    r.write('f.txt', lines(30, { 1: 'JOB marker', 25: 'same far change' }));
    r.tip = r.commit('BRO-9533: two hunks', '2026-12-17T12:10:00Z');
    r.git('checkout', '-q', 'main');
    r.write('f.txt', lines(30, { 1: 'MAIN marker', 25: 'same far change' }));
    r.sup = r.commit('BRO-9534: own', '2026-12-17T13:00:00Z');
    r.publish();
    const ev = computeSupersededEvidence(r.tip, r.sup, { cwd: r.dir });
    assert.equal(ev.ok, true, ev.error);
  } finally { r.cleanup(); }
});

test('refuse: tip deletes a file main modified (deletion never landed); non-ASCII/space paths work', () => {
  const r = makeRepo();
  try {
    r.write('héllo wörld.txt', lines(10));
    r.commit('add odd name');
    r.git('checkout', '-q', '-b', 'job');
    fs.rmSync(path.join(r.dir, 'héllo wörld.txt'));
    r.tip = r.commit('BRO-9533: delete', '2026-12-17T12:10:00Z');
    r.git('checkout', '-q', 'main');
    r.write('héllo wörld.txt', lines(10, { 1: 'MAIN edit' }));
    r.sup = r.commit('BRO-9534: edit', '2026-12-17T13:00:00Z');
    r.publish();
    const ev = computeSupersededEvidence(r.tip, r.sup, { cwd: r.dir });
    assert.equal(ev.ok, false);
    assert.match(ev.error, /deletes it/);
  } finally { r.cleanup(); }
});

test('refuse: an unlanded merge commit on the job branch', () => {
  const r = makeRepo();
  try {
    r.git('checkout', '-q', '-b', 'job');
    r.git('checkout', '-q', '-b', 'side');
    r.write('g.txt', lines(30, { 3: 'side' }));
    r.commit('side', '2026-12-17T12:01:00Z');
    r.git('checkout', '-q', 'job');
    r.write('g.txt', lines(30, { 20: 'jobside' }));
    r.commit('job g', '2026-12-17T12:02:00Z');
    r.git('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
    r.write('f.txt', lines(30, { 1: 'JOB marker' }));
    r.tip = r.commit('BRO-9533: marker', '2026-12-17T12:10:00Z');
    r.git('checkout', '-q', 'main');
    r.write('f.txt', lines(30, { 1: 'MAIN marker' }));
    r.sup = r.commit('BRO-9534: own', '2026-12-17T13:00:00Z');
    r.publish();
    const ev = computeSupersededEvidence(r.tip, r.sup, { cwd: r.dir });
    assert.equal(ev.ok, false);
  } finally { r.cleanup(); }
});

test('the superseded row is accepted by fanout-verified landingState (the BRO-9537 acceptance path)', () => {
  const { landingState } = require('./fanout-verified-core.js');
  const d = core.decideSuperseded(happy());
  const stranded = rows[2];
  const st = landingState([...rows.slice(0, 3), { ...d.row, ts: '2026-12-18T00:00:00.000Z' }]);
  assert.equal(st.landed, true);
  assert.equal(landingState([stranded]).landed, false);
});

// ── decideSuperseded (pure) ────────────────────────────────────────────────
const REF = 'BRO-9533';
const TASK = `linear:${REF}`;
const rows = [
  { ts: '2026-12-17T11:00:00.000Z', event: 'launch', taskId: TASK },
  { ts: '2026-12-17T11:00:05.000Z', event: 'job-spawned', taskId: TASK, jobId: 'j1' },
  { ts: '2026-12-17T12:30:00.000Z', event: 'job-stranded', taskId: TASK, jobId: 'j1', sha: 'aaaaaaaaaaaa' },
];
const evidence = { ok: true, tip: 'aaaaaaaaaaaa', sup: 'bbbbbbbbbbbb', tipPatchId: 'pid', conflictFiles: ['f.txt'], supersededAuthorTs: '2026-12-17T13:00:00Z' };
const happy = (o = {}) => ({
  ref: REF, rows, landing: { verdict: 'LANDED', sha: 'bbbbbbbbbbbb' }, checkout: { containsSha: true, dirtyCodePaths: [] },
  verify: { cmd: 'node --test scripts/lib/ack-landed-superseded.test.mjs', safe: true, exitCode: 0 },
  reason: 'tip only added a marker later rewritten by BRO-9534', ackedBy: 't', evidence, ...o,
});

test('decideSuperseded: happy path writes landed-acked with superseded:true', () => {
  const d = core.decideSuperseded(happy());
  assert.deepEqual(d.refusals, []);
  assert.equal(d.row.event, 'landed-acked');
  assert.equal(d.row.superseded, true);
  assert.equal(d.row.strandedSha, 'aaaaaaaaaaaa');
  assert.deepEqual(d.row.supersededFiles, ['f.txt']);
  assert.match(core.formatAckLine(REF, d.row), /supersedes stranded tip aaaaaaaaaaa/);
});

test('decideSuperseded: refuses non-stranded newest row, failed evidence, bad verify, pre-launch sup, unlanded sup', () => {
  assert.equal(core.decideSuperseded(happy({ rows: [...rows.slice(0, 2), { ts: '2026-12-17T12:30:00.000Z', event: 'job-stopped-short', taskId: TASK, jobId: 'j1' }] })).ok, false);
  assert.match(core.decideSuperseded(happy({ evidence: { ok: false, error: 'nope' } })).refusals.join('\n'), /supersession not established: nope/);
  assert.equal(core.decideSuperseded(happy({ evidence: null })).ok, false);
  assert.equal(core.decideSuperseded(happy({ verify: { cmd: 'x', safe: true, exitCode: 1 } })).ok, false);
  assert.match(core.decideSuperseded(happy({ evidence: { ...evidence, supersededAuthorTs: '2026-12-17T10:00:00Z' } })).refusals.join('\n'), /BEFORE this dispatch launched/);
  assert.equal(core.decideSuperseded(happy({ landing: { verdict: 'NOT_LANDED', sha: 'bbbbbbbbbbbb' } })).ok, false);
  assert.match(core.decideSuperseded(happy({ evidence: { ...evidence, tip: 'cccccccccccc' } })).refusals.join('\n'), /not the ledger's stranded tip/);
});
