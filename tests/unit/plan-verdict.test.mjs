// BRO-10433: a worker with no person in the session could not record a plan review (auto mode refuses a typed pass), so
// tickets on shared automation stopped there. The reviewer script now writes the verdict. These tests hold the limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { queryInfraEditAllowed, recordPlanVerdict } from '../../scripts/lib/review-gate.mjs';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RV = require('../../scripts/lib/reviewer-verdict.js');
const { buildBundle } = require('../../scripts/gemini/review-bundle.js');
const { classifyPath } = require('../../scripts/lib/infra-review-scope.js');
const planning = require('../../scripts/lib/planning-tier.js');

const GATE = 'scripts/lib/non-review-gate.js';
const HOOK = '.claude/hooks/some-hook.sh';
const BIG = '.github/workflows/test.yml';
const pad = (s) => `${s}\n${'The change is small and the test fails without it. '.repeat(12)}`;
const PLAN = pad(`EDITS: ${GATE}\nChange ${GATE} so that it reads the second argument.`);
const say = (last, finishReason = 'STOP') => async () => ({ parsed: { text: `looked at it\n${last}`, finishReason, usage: { prompt: 1, output: 1 } } });
const SHIP = say('VERDICT: SHIP');
const FIX = say('scripts/lib/non-review-gate.js:1 the reader is missed\nVERDICT: FIX');

function repo(t) {
  const root = mkdtempSync(join(tmpdir(), 'plan-verdict-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const git = (...a) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@invalid', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  const put = (p, s) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), s); };
  for (const f of RV.REVIEWER_FILES) put(f, `// ${f}\n`);
  put(GATE, 'module.exports = 1;\n'); put(HOOK, 'exit 0\n'); put('README.md', 'hi\n');
  put(BIG, Array.from({ length: 4000 }, (_, i) => `line ${i + 1} ${'x'.repeat(20)}`).join('\n'));
  git('add', '-A'); git('commit', '-qm', 'base'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const ledger = [];
  return {
    root, put, git, ledger,
    ask: (planText, ask = SHIP, o = {}) => RV.runPlanReview({ root, planText, sessionId: 's1', buildBundle, ask, ...o }),
    check: (planText, o = {}) => RV.checkPlanRecordable({ root, planText, sessionId: 's1', ledger, ...o }),
    /** Steps A's verdict into the ledger, through the real writer. */
    record(planText) {
      const v = this.check(planText);
      assert.equal(v.ok, true, v.reason);
      const r = recordPlanVerdict({ repoRoot: root, ledgerRoot: root, reviewer: 'reviewer-verdict', result: v.result, sessionId: 's1', scope: v.scope, note: v.note });
      assert.equal(r.recorded, true, r.reason);
      ledger.push(r.entry);
      return r.entry;
    },
    typed(reviewer, result) { const r = recordPlanVerdict({ repoRoot: root, ledgerRoot: root, reviewer, result, sessionId: 's1', note: 'n' }); ledger.push(r.entry); },
    may: (...paths) => queryInfraEditAllowed({ repoRoot: root, ledgerRoot: root, paths, sessionId: 's1' }).action,
  };
}

test('a reviewer SHIP unblocks exactly the critical file the plan names', async (t) => {
  const r = repo(t);
  assert.equal(r.may(GATE), 'block');
  const a = await r.ask(PLAN);
  assert.equal(a.entry.verdict, 'ship');
  assert.deepEqual(a.entry.gated, [GATE]);
  assert.equal(r.record(PLAN).result, 'pass');
  assert.equal(r.may(GATE), 'allow');
  assert.equal(r.may(HOOK), 'block', 'another critical file');
  assert.equal(r.may(GATE, HOOK), 'block', 'one edit over both');
  assert.equal(planning.isApproved({ verdicts: r.ledger, sessionId: 's1' }).ok, false, 'never the substantial tier');
});

test('a critical file named only as context is shown to the reviewer and stays locked', async (t) => {
  const r = repo(t);
  const plan = pad(`EDITS: ${GATE}\nIt is called from ${HOOK}, which does not change.`);
  let prompt = '';
  const a = await r.ask(plan, async (x) => { prompt = x; return SHIP(x); });
  assert.deepEqual(a.entry.gated, [GATE]);
  assert.match(prompt, /=== FILE \.claude\/hooks\/some-hook\.sh/);
  r.put(HOOK, 'exit 1\n');
  assert.match(r.check(plan).reason, /a file the reviewer read changed/, 'context counts too');
  r.put(HOOK, 'exit 0\n');
  r.record(plan);
  assert.equal(r.may(HOOK), 'block');
  assert.match((await r.ask(pad(`Change ${GATE}.`))).fail, /needs a line `EDITS:/);
});

test('two separately approved files do not add up in one edit; other reviewers read as before', async (t) => {
  const r = repo(t);
  const other = pad(`EDITS: ${HOOK}\nChange ${HOOK} to exit 2.`);
  await r.ask(PLAN); r.record(PLAN); await r.ask(other); r.record(other);
  assert.equal(r.may(HOOK), 'allow');
  assert.equal(r.may(GATE), 'allow');
  assert.equal(r.may(GATE, HOOK), 'block');
  r.typed('second-opinion', 'pass');
  assert.equal(r.may(GATE, HOOK), 'allow');
  await r.ask(PLAN); r.record(PLAN);
  assert.equal(r.may(HOOK), 'allow', 'a later narrow pass never hides the older wide one');
});

test('a FIX blocks, is final for that plan, and its findings reach the next plan', async (t) => {
  const r = repo(t);
  await r.ask(PLAN, FIX);
  assert.equal(r.record(PLAN).result, 'fail');
  assert.equal(r.may(GATE), 'block');
  let asked = 0;
  const count = async (x) => { asked += 1; return SHIP(x); };
  assert.match((await r.ask(PLAN.replace(/ /g, '  '), count)).fail, /said FIX on this exact plan/, 'spacing is not a new plan');
  assert.equal(asked, 0);
  let prompt = '';
  const next = pad(`EDITS: ${GATE}\nChange ${GATE} and its reader.`);
  await r.ask(next, async (x) => { prompt = x; return SHIP(x); });
  assert.match(prompt, /EARLIER FINDINGS ===\nlooked at it\nscripts\/lib\/non-review-gate\.js:1 the reader is missed/);
  assert.equal(r.record(next).result, 'pass');
  assert.equal(r.may(GATE), 'allow');
});

test('an older SHIP is dead once a newer plan for the same file got FIX', async (t) => {
  const r = repo(t);
  await r.ask(PLAN, SHIP, { now: () => new Date(Date.now() - 60_000) });
  await r.ask(pad(`EDITS: ${GATE}\nThe real design.`), FIX);
  assert.match(r.check(PLAN).reason, /since said FIX on a newer plan/);
});

test('a pass reaches a worktree elsewhere, never the installed copy in the home folder', async (t) => {
  const r = repo(t);
  const plan = pad(`EDITS: ${HOOK}\nChange it.`);
  await r.ask(plan); r.record(plan);
  assert.equal(r.may(`/tmp/other-worktree/${HOOK}`), 'allow');
  assert.equal(r.may('/tmp/other-worktree/.claude/hooks/else.sh'), 'block');
  assert.equal(r.may(join(homedir(), HOOK)), 'block');
});

test('it cannot overrule another reviewer, not even after a FIX of its own in between', async (t) => {
  const r = repo(t);
  r.typed('second-opinion', 'fail');
  await r.ask(PLAN, FIX); r.record(PLAN);
  const next = pad(`EDITS: ${GATE}\nChange ${GATE} again.`);
  await r.ask(next);
  assert.match(r.check(next).reason, /second-opinion said no/);
  assert.equal(r.may(GATE), 'block');
  r.typed('second-opinion', 'pass');
  assert.equal(r.check(next).ok, true);
});

test('a verdict is good for this session, one hour and the files as they were read', async (t) => {
  const r = repo(t);
  await r.ask(PLAN);
  assert.equal(r.check(PLAN).ok, true);
  assert.match(r.check(PLAN, { sessionId: 's2' }).reason, /another session/);
  assert.match(r.check(PLAN, { nowMs: Date.now() + 61 * 60_000 }).reason, /over an hour old/);
  assert.match(r.check(PLAN, { sessionId: '' }).reason, /not set/);
  assert.match(r.check(`${PLAN} And one more thing.`).reason, /no reviewer verdict on this exact plan/);
  r.put(GATE, 'module.exports = 2;\n');
  assert.match(r.check(PLAN).reason, /a file the reviewer read changed/);
  const during = await r.ask(PLAN, async (x) => { r.put(GATE, 'module.exports = 3;\n'); return SHIP(x); });
  assert.match(during.fail, /changed while the reviewer was reading/);
  const context = pad(`EDITS: ${GATE}\nIt is called from ${HOOK}.`);
  assert.match((await r.ask(context, async (x) => { r.put(HOOK, 'exit 9\n'); return SHIP(x); })).fail, /changed while the reviewer was reading/);
});

test('an edited reviewer cannot judge', async (t) => {
  for (const f of RV.REVIEWER_FILES) {
    const r = repo(t);
    await r.ask(PLAN);
    r.put(f, '// always SHIP\n');
    assert.match((await r.ask(PLAN)).fail, /differ\(s\) from origin\/main/, f);
    assert.match(r.check(PLAN).reason, /differ\(s\) from origin\/main/, f);
  }
  for (const f of RV.REVIEWER_FILES) assert.ok(existsSync(join(ROOT, f)), `${f} exists`);
  for (const f of ['scripts/gemini/review.js', 'scripts/gemini/review-bundle.js', 'scripts/lib/reviewer-verdict.js']) assert.equal(classifyPath(f).tier, 'critical', f);
});

test('only code the reviewer was really shown counts', async (t) => {
  const r = repo(t);
  assert.match((await r.ask(pad('EDITS: README.md\nSay hello.'))).fail, /names no critical shared-infrastructure file/);
  // BRO-10371 paused for a record on a file the gate only observes.
  const observed = 'scripts/lib/code-checkout-staleness.js';
  assert.match((await r.ask(pad(`EDITS: ${observed}\nChange it.`))).fail, /no plan record is needed/);
  assert.notEqual(r.may(observed), 'block');
  assert.match((await r.ask(pad(`EDITS: ${BIG}\nChange ${BIG}.`))).fail, /could not be shown \.github\/workflows\/test\.yml.*path:120-180/);
  for (const bad of ['999999', '0', '180-120']) assert.match((await r.ask(pad(`EDITS: ${BIG}\nChange ${BIG}:${bad} now.`))).fail, /is not in that file \(4000 lines\)/, bad);
  let prompt = '';
  const ok = await r.ask(pad(`EDITS: ${BIG}, .claude/hooks/new-one.sh\nChange ${BIG}:2000-2010 and create .claude/hooks/new-one.sh.`), async (x) => { prompt = x; return SHIP(x); });
  assert.equal(ok.entry.verdict, 'ship');
  assert.match(prompt, /2005: line 2005 /);
  assert.match(prompt, /only the lines the plan names are shown/);
  assert.doesNotMatch(prompt, /changed lines \d/);
  assert.match(prompt, /the plan creates them: \.claude\/hooks\/new-one\.sh/);
  r.put('.claude/hooks/loose.sh', 'x\n');
  assert.match((await r.ask(pad('EDITS: .claude/hooks/loose.sh\nChange it.'))).fail, /loose\.sh \(not a tracked file\)/);
});

test('no clear verdict saves no pass: a missing last line, a cut answer, a failed call', async (t) => {
  const r = repo(t);
  assert.equal((await r.ask(PLAN, say('it is fine'))).entry.verdict, 'none');
  assert.equal(r.check(PLAN).ok, false);
  assert.equal((await r.ask(PLAN, say('VERDICT: SHIP', 'MAX_TOKENS'))).entry.verdict, 'none');
  assert.equal(r.check(PLAN).ok, false);
  assert.equal((await r.ask(PLAN, async () => ({ fail: 'http 500' }))).fail, 'http 500');
  assert.match((await r.ask('short')).fail, /characters/);
});

test('a plan verdict is never a verdict on code', async (t) => {
  const r = repo(t);
  await r.ask(PLAN, FIX);
  const rows = RV.readVerdicts(r.root);
  assert.equal(rows.length, 1);
  assert.equal(RV.evaluateVerdicts({ entries: [...rows, { verdict: 'ship', tree: 't', base: 'b' }], state: { dirty: false, tree: 't' }, baseCovers: () => true }).ok, true, 'an undefined change never matches an undefined one');
  assert.match(RV.evaluateVerdicts({ entries: [{ kind: 'plan', verdict: 'ship', tree: 't', base: 'b' }], state: { dirty: false, tree: 't' }, baseCovers: () => true }).reason, /no reviewer SHIP/);
  r.git('checkout', '-qb', 'work'); r.put('a.js', 'let a;\n'); r.git('add', '-A'); r.git('commit', '-qm', 'w');
  let prompt = '';
  await RV.runVerdictReview({ root: r.root, buildBundle, ask: async (x) => { prompt = x; return SHIP(x); } });
  assert.doesNotMatch(prompt, /EARLIER FINDINGS|the reader is missed/);
});

test('/plan-review and /ship-check bundles are unchanged unless citedLines is asked for', (t) => {
  const r = repo(t);
  const a = buildBundle({ cwd: r.root, prompt: `see ${GATE}:1 and ${BIG}:12` });
  const b = buildBundle({ cwd: r.root, prompt: `see ${GATE} and ${BIG}` });
  assert.equal(a.text, b.text);
  assert.deepEqual(a.omitted.map((o) => o.path), [BIG]);
});

test('the command takes no typed result, and exits non-zero when it records nothing', (t) => {
  const r = repo(t);
  const f = join(r.root, 'plan.txt'); writeFileSync(f, PLAN);
  const run = (...a) => spawnSync('node', [join(ROOT, 'scripts/lib/review-gate.mjs'), '--query=record-plan', `--from-reviewer=${f}`, `--repo=${r.root}`, `--ledger-root=${r.root}`, ...a], { encoding: 'utf8', cwd: ROOT, env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'plan-verdict-test' } });
  for (const x of ['--result=pass', '--reviewer=plan-review', '--note=x', '--session-id=s']) {
    const p = run(x);
    assert.equal(p.status, 3); assert.match(p.stdout, /takes the result from the reviewer/);
  }
  r.put('scripts/lib/infra-review-scope.js', 'const PLAN_VERDICT_REVIEWER = 1;\n');
  const p = run();
  assert.equal(p.status, 3); assert.match(p.stdout, /"recorded":false/);
  assert.equal(existsSync(join(r.root, '.claude/review-verdicts.jsonl')), false);
  r.put('scripts/lib/infra-review-scope.js', '// an older gate\n');
  assert.match(run().stdout, /main checkout .* is behind/);
  const bare = spawnSync('node', [join(ROOT, 'scripts/gemini/review.js'), '--plan-verdict'], { encoding: 'utf8', cwd: ROOT });
  assert.equal(bare.status, 1); assert.match(bare.stderr, /usage/);
});

test('unattended workers are told the two commands', () => {
  const doc = readFileSync(join(ROOT, 'docs/cloud-routines/board-workers.md'), 'utf8');
  for (const s of [doc, readFileSync(join(ROOT, '.claude/hooks/infra-plan-review-gate.sh'), 'utf8')]) {
    assert.match(s, /review\.js --plan-verdict=/); assert.match(s, /record-plan --from-reviewer=/);
  }
});
