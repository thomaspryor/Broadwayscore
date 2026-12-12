// BRO-8863: `record-owner-answer.js BRO-N --choice void` hung 25+ minutes on a visual hold asked days ago, because
// voidFacts deepened main with --shallow-since=<ask - 6h> (~1,400 commits a day), and the orphaned fetch kept
// .git/shallow.lock after the caller was killed. Old asks now go to GitHub's compare; every network git call is
// bounded and kills its whole process group.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const roa = require('../../scripts/record-owner-answer.js');
const stale = require('../../scripts/lib/void-stale-hold.js');
const { runBounded } = require('../../scripts/lib/bounded-git.js');

const HOLD = 'visual-hold/bro-1';
const BLOB_A = 'a'.repeat(40);
const BLOB_B = 'b'.repeat(40);
const issueAsked = (msAgo) => ({
  identifier: 'BRO-1', createdAt: new Date(Date.now() - msAgo).toISOString(), comments: { nodes: [] },
  description: `VISUAL-APPROVAL: patch=0123456789abcdef0123456789abcdef01234567 verdict=0123456789abcdef hold=${HOLD}`,
});
const DAYS = 86400 * 1000;

// A shallow clone where the hold still exists; records every git call. ls-tree answers main's blob for src/p.tsx.
function shallowGit(mainBlob = BLOB_A, { holdExists = true } = {}) {
  const calls = [];
  const git = (args) => {
    calls.push(args);
    if (args[0] === 'rev-parse') return 'true';
    if (args[0] === 'ls-remote') return holdExists ? `deadbeef\trefs/heads/${HOLD}` : '';
    if (args.includes('ls-tree')) return mainBlob ? `100644 blob ${mainBlob}\tsrc/p.tsx\0` : '';
    return '';
  };
  return { git, calls };
}
const compareSays = (payload) => { const seen = []; return { seen, githubApi: async (p) => { seen.push(p); return payload; } }; };
const noLocalProof = { changeOnMain: () => { throw new Error('local check must not run for an old ask'); }, landedSameChange: () => false };

test('a hold asked more than 2 days ago never fetches with --shallow-since and asks GitHub compare', async () => {
  const { git, calls } = shallowGit();
  const api = compareSays({ ahead_by: 1, files: [{ filename: 'src/p.tsx', status: 'modified', sha: BLOB_A }] });
  const facts = await roa.voidFacts(issueAsked(3 * DAYS), 'never mind', { git, githubApi: api.githubApi, ...noLocalProof });
  assert.equal(facts.error, undefined);
  for (const a of calls.filter((c) => c[0] === 'fetch')) assert.ok(!a.some((x) => String(x).startsWith('--shallow-since')), `no by-date deepen: ${a.join(' ')}`);
  assert.deepEqual(api.seen, [`repos/thomaspryor/Broadwayscore/compare/main...${HOLD}`]);
  assert.equal(facts.holdSettled, true, 'main holds the file exactly as the hold has it');
});

test('compare says the hold still differs from main => holdSettled false, and the Void is refused', async () => {
  const api = compareSays({ ahead_by: 2, files: [{ filename: 'src/p.tsx', status: 'modified', sha: BLOB_A }] });
  const facts = await roa.voidFacts(issueAsked(5 * DAYS), 'no', { git: shallowGit(BLOB_B).git, githubApi: api.githubApi, ...noLocalProof });
  assert.equal(facts.holdSettled, false);
  const r = await roa.decide(issueAsked(5 * DAYS), 'void', 'no', { git: shallowGit(BLOB_B).git, githubApi: api.githubApi, ...noLocalProof });
  assert.match(r.error, /not on main/);
});

test('compare says identical (ahead_by 0, or no files differ) => holdSettled true', async () => {
  for (const payload of [{ ahead_by: 0, files: [] }, { ahead_by: 3, files: [] }]) {
    const facts = await roa.voidFacts(issueAsked(4 * DAYS), 'ok', { git: shallowGit(null).git, githubApi: compareSays(payload).githubApi, ...noLocalProof });
    assert.equal(facts.holdSettled, true, JSON.stringify(payload));
  }
});

test('compare API failure, a bad payload or a truncated file list => error (fails closed)', async () => {
  const boom = async () => { throw new Error('GitHub API GET compare -> HTTP 502'); };
  const failed = await roa.decide(issueAsked(3 * DAYS), 'void', 'ok', { git: shallowGit().git, githubApi: boom, ...noLocalProof });
  assert.match(failed.error, /could not check the held change/);
  assert.match(failed.error, /HTTP 502/);
  for (const payload of [null, {}, { ahead_by: 1 }, { ahead_by: 1, files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}`, status: 'added', sha: BLOB_A })) }]) {
    const f = await roa.voidFacts(issueAsked(3 * DAYS), 'ok', { git: shallowGit().git, githubApi: compareSays(payload).githubApi, ...noLocalProof });
    assert.ok(f.error, `fails closed on ${JSON.stringify(payload).slice(0, 40)}`);
  }
});

test('old ask, hold gone, owner said yes: GitHub search decides, no by-date deepen', async () => {
  const { git, calls } = shallowGit(BLOB_A, { holdExists: false });
  const found = await roa.voidFacts(issueAsked(3 * DAYS), 'Yes', { git, githubApi: async (p) => { assert.match(p, /^search\/commits\?q=/); return { items: [{ commit: { message: 'BRO-1: ship it' } }] }; }, ...noLocalProof });
  assert.equal(found.holdSettled, true);
  const other = await roa.voidFacts(issueAsked(3 * DAYS), 'Yes', { git, githubApi: async () => ({ items: [{ commit: { message: 'BRO-12: other' } }] }), ...noLocalProof });
  assert.deepEqual([other.holdSettled, other.holdGone], [false, true]);
  assert.equal(calls.filter((c) => c[0] === 'fetch').length, 0);
});

test('a recent ask on a shallow clone still uses the local by-date window (unchanged path)', async () => {
  const { git, calls } = shallowGit();
  const facts = await roa.voidFacts(issueAsked(3600 * 1000), 'ok', { git, githubApi: async () => { throw new Error('not used'); }, changeOnMain: () => true, landedSameChange: () => false });
  assert.equal(facts.holdSettled, true);
  assert.ok(calls.some((a) => a[0] === 'fetch' && a.some((x) => String(x).startsWith('--shallow-since'))));
});

test('pure helpers: stale threshold, compare expectations, ls-tree parse', () => {
  const now = 2_000_000_000;
  assert.equal(stale.isStaleAsk(now - 2 * 86400 + 60, now), false);
  assert.equal(stale.isStaleAsk(now - 2 * 86400 - 60, now), true);
  const exp = stale.compareExpectations({ ahead_by: 1, files: [
    { filename: 'a', status: 'modified', sha: BLOB_A }, { filename: 'gone', status: 'removed', sha: BLOB_B },
    { filename: 'new', status: 'renamed', previous_filename: 'old', sha: BLOB_B }] });
  const blobs = stale.parseLsTree(`100644 blob ${BLOB_A}\ta\u0000100644 blob ${BLOB_B}\tnew\u0000`);
  assert.equal(stale.mainMatches(exp.want, blobs), true);
  assert.equal(stale.mainMatches(exp.want, new Map([...blobs, ['old', BLOB_A]])), false, 'renamed-away path still on main');
});

test('a timed-out command is killed with its whole process group, and the error says the hold is too old', async () => {
  // The shell starts a grandchild sleep: the group kill must take both the shell and the sleep.
  const started = Date.now();
  const p = runBounded('sh', ['-c', 'sleep 37 & wait'], { timeoutMs: 400, timeoutMessage: 'the hold is too old to check locally' });
  await assert.rejects(p, (e) => e.timedOut === true && /too old to check locally/.test(e.message));
  assert.ok(Date.now() - started < 5000, 'returned promptly');
  // Probe the group: nothing in it may still be alive.
  await new Promise((r) => setTimeout(r, 100));
  const { execFileSync } = await import('node:child_process');
  const leftovers = execFileSync('sh', ['-c', "ps -eo pid,args | grep '[s]leep 37' || true"], { encoding: 'utf8' }).trim();
  assert.equal(leftovers, '', `orphaned sleep survived: ${leftovers}`);
});

test('runBounded resolves stdout and rejects a non-zero exit', async () => {
  assert.equal(await runBounded('sh', ['-c', 'echo hi']), 'hi');
  await assert.rejects(runBounded('sh', ['-c', 'echo bad >&2; exit 3']), /exit 3.*bad/);
});

test('cardOnMainSince: full UTC timestamp, and a revert commit is not proof', async () => {
  const { cardOnMainSince } = await import('../../scripts/lib/void-stale-hold.js').then((m) => m.default || m);
  let q = '';
  const api = async (p) => { q = decodeURIComponent(p); return { items: [{ commit: { message: 'Revert "BRO-9 fix"\n\nThis reverts commit abc1234' } }] }; };
  assert.equal(await cardOnMainSince('BRO-9', 1700000000, { githubApi: api }), false);
  assert.match(q, /committer-date:>=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/);
  const ok = async () => ({ items: [{ commit: { message: 'BRO-9: real fix' } }] });
  assert.equal(await cardOnMainSince('BRO-9', 1700000000, { githubApi: ok }), true);
});

// BRO-8897: void-stale-hold's githubApi goes through gh-api-client, which reads GH_TOKEN || GITHUB_TOKEN. The CI step
// that runs the --execute must export a token, or compare/search run unauthenticated (60/h per runner IP) and a 403
// refuses the Void.
test('record-owner-answer.yml: the step that runs the script exports GH_TOKEN', async () => {
  const fs = await import('node:fs');
  const yaml = require('js-yaml');
  const wf = yaml.load(fs.readFileSync(new URL('../../.github/workflows/record-owner-answer.yml', import.meta.url), 'utf8'));
  const steps = Object.values(wf.jobs).flatMap((j) => j.steps || []).filter((s) => /scripts\/record-owner-answer\.js/.test(s.run || ''));
  assert.ok(steps.length >= 1, 'no step runs scripts/record-owner-answer.js');
  for (const s of steps) assert.match(String((s.env || {}).GH_TOKEN || ''), /^\$\{\{\s*(github\.token|secrets\.GITHUB_TOKEN)\s*\}\}$/, `step "${s.name}" lacks GH_TOKEN`);
});

// BRO-9085: a FRESH ask (inside the 2-day window) on a shallow clone whose hold was forked before the shallow window has
// no merge base with the deepened main. The local proofs fail closed ("not on main") for a change that is on main; GitHub
// compare must decide instead. With a merge base, the local result stands.
test('BRO-9085: fresh ask, hold forked outside the shallow window (no merge base) falls back to GitHub compare', async () => {
  const calls = [];
  const git = (args) => {
    calls.push(args);
    if (args[0] === 'rev-parse') return 'true';
    if (args[0] === 'ls-remote') return `deadbeef\trefs/heads/${HOLD}`;
    if (args[0] === 'merge-base') { const e = new Error('no merge base'); e.stderr = 'fatal: no merge base'; throw e; }
    if (args.includes('ls-tree')) return `100644 blob ${BLOB_A}\tsrc/p.tsx\0`;
    return '';
  };
  const api = compareSays({ ahead_by: 1, files: [{ filename: 'src/p.tsx', status: 'modified', sha: BLOB_A }] });
  const localFails = { changeOnMain: () => false, landedSameChange: () => false };
  const facts = await roa.voidFacts(issueAsked(1 * 3600 * 1000), 'never mind', { git, githubApi: api.githubApi, ...localFails });
  assert.equal(facts.error, undefined);
  assert.equal(facts.holdSettled, true, 'main already holds the hold\'s file: not "not on main"');
  assert.deepEqual(api.seen, [`repos/thomaspryor/Broadwayscore/compare/main...${HOLD}`]);
});

test('BRO-9085: fallback still refuses when compare says the hold differs from main, and is skipped when a merge base exists', async () => {
  const mk = (base) => (args) => {
    if (args[0] === 'rev-parse') return 'true';
    if (args[0] === 'ls-remote') return `deadbeef\trefs/heads/${HOLD}`;
    if (args[0] === 'merge-base') { if (!base) throw new Error('no merge base'); return 'abc123'; }
    if (args.includes('ls-tree')) return `100644 blob ${BLOB_B}\tsrc/p.tsx\0`;
    return '';
  };
  const localFails = { changeOnMain: () => false, landedSameChange: () => false };
  const differs = compareSays({ ahead_by: 2, files: [{ filename: 'src/p.tsx', status: 'modified', sha: BLOB_A }] });
  const f1 = await roa.voidFacts(issueAsked(3600 * 1000), 'no', { git: mk(false), githubApi: differs.githubApi, ...localFails });
  assert.equal(f1.holdSettled, false);
  const unused = compareSays({ ahead_by: 0, files: [] });
  const f2 = await roa.voidFacts(issueAsked(3600 * 1000), 'no', { git: mk(true), githubApi: unused.githubApi, ...localFails });
  assert.equal(f2.holdSettled, false);
  assert.deepEqual(unused.seen, [], 'merge base present: GitHub is not asked');
});

// BRO-9085 review: the compare fallback must not run on the approve path (forceAffirmative), where a wrong "settled"
// would silently turn the owner's yes into a void. Fails with the `!deps.forceAffirmative` guard removed.
test('BRO-9085: compare fallback is skipped when forceAffirmative is set', async () => {
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'true';
    if (args[0] === 'ls-remote') return `deadbeef\trefs/heads/${HOLD}`;
    if (args[0] === 'merge-base') throw new Error('no merge base');
    if (args.includes('ls-tree')) return `100644 blob ${BLOB_A}\tsrc/p.tsx\0`;
    return '';
  };
  const api = compareSays({ ahead_by: 0, files: [] });
  const localFails = { changeOnMain: () => false, landedSameChange: () => false };
  const facts = await roa.voidFacts(issueAsked(3600 * 1000), 'yes', { git, githubApi: api.githubApi, forceAffirmative: true, ...localFails });
  assert.equal(facts.holdSettled, false);
  assert.deepEqual(api.seen, [], 'approve path: GitHub compare is not consulted');
});

// BRO-9085 skeptic review: the logged failure path and the real approve entry point (decide), not just voidFacts.
const noBaseGit = (args) => {
  if (args[0] === 'rev-parse') return 'true';
  if (args[0] === 'ls-remote') return `deadbeef\trefs/heads/${HOLD}`;
  if (args[0] === 'merge-base') throw new Error('no merge base');
  if (args.includes('ls-tree')) return `100644 blob ${BLOB_A}\tsrc/p.tsx\0`;
  return '';
};
const localFailsToo = { changeOnMain: () => false, landedSameChange: () => false };

test('BRO-9085: a throwing GitHub compare is logged and the void stays refused (no throw)', async () => {
  const logged = [];
  const orig = console.error; console.error = (...a) => logged.push(a.join(' '));
  try {
    const githubApi = async () => { throw new Error('API 502'); };
    const facts = await roa.voidFacts(issueAsked(3600 * 1000), 'no', { git: noBaseGit, githubApi, ...localFailsToo });
    assert.equal(facts.holdSettled, false);
    assert.equal(facts.error, undefined);
  } finally { console.error = orig; }
  assert.ok(logged.some((l) => /GitHub compare unavailable for visual-hold\/bro-1: API 502/.test(l)), `logged: ${logged}`);
});

test('BRO-9085: decide(approve) never reaches the compare fallback; decide(void) with the same facts does', async () => {
  const api = compareSays({ ahead_by: 0, files: [] });
  const deps = { git: noBaseGit, githubApi: api.githubApi, ...localFailsToo };
  const approve = await roa.decide(issueAsked(3600 * 1000), 'approve', 'yes', deps);
  assert.deepEqual(api.seen, [], 'approve: GitHub compare not consulted');
  assert.match(approve.error || '', /not on main yet/, 'owner yes is judged by local git only: still "ship it yourself", never a void');
  const v = await roa.decide(issueAsked(3600 * 1000), 'void', 'never mind', deps);
  assert.equal(api.seen.length, 1, 'void: compare consulted');
  assert.doesNotMatch(v.error || '', /not on main/, 'void: compare said settled, so the false "not on main" refusal is gone');
});
