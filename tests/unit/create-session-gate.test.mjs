// BRO-8239: the create_session gate reports every violation in one refusal, its BUDGET text never
// contradicts the Opus cap, and `session-model.js --create-args` output passes the real hook unchanged.
// Uses the real scripts/lib/create-session-gate.js, the real hook and the real session-model.js CLI
// (Linear and the Codex lane stubbed through a preload).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { spawnSyncStdinFile } from '../helpers/spawn-stdin-file.mjs';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(new URL('.', import.meta.url).pathname, '..', '..');
const HOOK = path.join(REPO_ROOT, '.claude', 'hooks', 'block-prompting-remote-tools.sh');
const G = require('../../scripts/lib/create-session-gate.js');
const { OPUS_MAX_BUDGET_H } = require('../../scripts/lib/opus-launch-check.js');
const { DISPATCH_SONNET, DISPATCH_OPUS } = require('../../scripts/lib/models.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-gate-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const CANON = G.CANON_URL;
const REPORT = 'REPORT-BACK: send_message @parent';

// A preload that stubs Linear (getIssue), the Opus budget and the Codex lane for every node process.
function stub(cards, extra = '') {
  const p = path.join(tmp, `stub-${Object.keys(cards).join('-') || 'none'}${extra ? '-x' : ''}.js`);
  fs.writeFileSync(p, `const c = require(${JSON.stringify(path.join(REPO_ROOT, 'scripts/lib/linear-client.js'))});
const cards = ${JSON.stringify(cards)};
c.getIssue = async (id) => cards[id] || null;
require(${JSON.stringify(path.join(REPO_ROOT, 'scripts/lib/opus-budget.js'))}).loadOpusBudget = async () => null;
require(${JSON.stringify(path.join(REPO_ROOT, 'scripts/lib/codex-route.js'))}).readGhaLaneHealth = async () => ({ ok: false, reason: 'stubbed' });
${extra}`);
  return p;
}
const envWith = (preload) => ({ ...process.env, HOME: os.tmpdir(), CLAUDE_PROJECT_DIR: REPO_ROOT, REMOTE_TOOL_BLOCKER_DISABLE: '', OPUS_BUDGET_DISABLED: '', SESSION_FANOUT_CREATE_DISABLE: '1', PLAN_ONLY_CREATE_SESSION_DISABLE: '1', LINEAR_API_KEY: 'stub', NODE_OPTIONS: `--require ${preload}` });

function hook(toolInput, preload) {
  const res = spawnSyncStdinFile('bash', [HOOK], { input: JSON.stringify({ tool_name: 'mcp__claude-code-remote__create_session', tool_input: toolInput }), encoding: 'utf8', env: envWith(preload) });
  assert.equal(res.status, 0, res.stderr);
  const out = res.stdout.trim();
  return out ? JSON.parse(out).hookSpecificOutput.permissionDecisionReason : null;
}

const card = (identifier, over) => ({ identifier, title: 'Fix the parser', priority: 3, description: 'Fix it.', comments: { nodes: [] }, ...over });
const CARDS = { 'BRO-11': card('BRO-11', { priority: 1 }), 'BRO-12': card('BRO-12') };
const PRELOAD = () => stub(CARDS);
const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const sessionModel = (args, preload = PRELOAD()) => spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'session-model.js'), ...args], { encoding: 'utf8', env: envWith(preload) });
function createArgs(id) {
  const res = sessionModel([id, '--create-args']);
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

test('--create-args output passes the real hook unchanged: Opus (P0) card and Sonnet card', () => {
  const opus = createArgs('BRO-11');
  assert.equal(opus.model, DISPATCH_OPUS);
  assert.match(opus.prompt, new RegExp(`\\n${esc(G.budgetLine(OPUS_MAX_BUDGET_H))}\\n`));
  assert.match(opus.prompt, /\nMODEL-REASON: \S/);
  assert.deepEqual(opus.tags, ['bro-11']);
  assert.match(opus.title, /^BRO-11: /);
  assert.equal(hook(opus, PRELOAD()), null);

  const sonnet = createArgs('BRO-12');
  assert.equal(sonnet.model, DISPATCH_SONNET);
  assert.match(sonnet.prompt, new RegExp(`\\n${esc(G.budgetLine(G.DEFAULT_BUDGET_H))}\\n`));
  assert.doesNotMatch(sonnet.prompt, /MODEL-REASON/);
  assert.equal(hook(sonnet, PRELOAD()), null);
  // Exactly the create_session fields, nothing the tool would reject.
  assert.deepEqual(Object.keys(sonnet).sort(), ['model', 'prompt', 'source_url', 'tags', 'title']);
});

test('a prompt breaking 3 rules gets all 3 in one refusal, numbered, pointing at --create-args', () => {
  const r = hook({ model: 'opus', source_url: CANON, prompt: 'Fix BRO-12.' }, PRELOAD());
  assert.match(r, /breaks 3 rules/);
  assert.match(r, /\n1\. .*full id/);
  assert.match(r, /\n2\. .*BUDGET/);
  assert.match(r, /\n3\. .*REPORT-BACK/);
  assert.match(r, /session-model\.js BRO-N --create-args/);
});

test('the five refusal shapes from the reopened card each come back, with every co-occurring rule', () => {
  // 7x MODEL-REASON missing + 7x Opus 6h: one Opus prompt with both problems gets both.
  const both = hook({ model: DISPATCH_OPUS, source_url: CANON, title: 'BRO-11: x', tags: ['bro-11'], prompt: `BUDGET: 6h\n${REPORT}` }, PRELOAD());
  assert.match(both, /breaks 2 rules/);
  assert.match(both, /MODEL-REASON/);
  assert.match(both, new RegExp(`at most BUDGET: ${OPUS_MAX_BUDGET_H}h \\(this one says 6h\\)`));
  // 2x short model id.
  assert.match(hook({ model: 'sonnet', source_url: CANON, prompt: `BUDGET: 6h\n${REPORT}` }, PRELOAD()), /full id/);
  // 2x BUDGET missing: on Opus the pasteable line is within the Opus cap, never 6h.
  const miss = hook({ model: DISPATCH_OPUS, source_url: CANON, title: 'BRO-11: x', prompt: `MODEL-REASON: P0\n${REPORT}` }, PRELOAD());
  assert.ok(miss.includes(`Paste this as its own prompt line (BRO-8239): ${G.budgetLine(OPUS_MAX_BUDGET_H)}`), miss);
  // 1x card policy says Sonnet: it is listed with the other rules, and the Opus-only fixes are dropped.
  const pol = hook({ model: DISPATCH_OPUS, source_url: CANON, title: 'BRO-12: x', tags: ['bro-12'], prompt: 'Fix it.' }, PRELOAD());
  assert.match(pol, /card policy puts this session on Sonnet/);
  assert.match(pol, new RegExp(`pass model "${DISPATCH_SONNET}"`));
  assert.doesNotMatch(pol, /needs a `MODEL-REASON/);
  assert.ok(pol.includes(G.budgetLine(G.DEFAULT_BUDGET_H)), pol);
  assert.doesNotMatch(pol, new RegExp(`BUDGET: ${OPUS_MAX_BUDGET_H}h`));
  assert.match(pol, /REPORT-BACK/);
  assert.match(pol, /breaks 3 rules/);
});

test('no refusal contradicts another: every pasteable BUDGET line passes the gate it came from', () => {
  for (const model of [DISPATCH_OPUS, DISPATCH_SONNET]) {
    const v = G.syncViolations({ model, source_url: CANON, prompt: 'MODEL-REASON: P0' }, {});
    const miss = v.find((x) => x.id === 'budget-missing');
    assert.ok(miss.fix.endsWith(G.budgetLine(miss.budgetH)), model);
    const again = G.syncViolations({ model, source_url: CANON, prompt: `MODEL-REASON: P0\n${G.budgetLine(miss.budgetH)}\n${REPORT}` }, {});
    assert.deepEqual(again, [], model);
  }
});

test('a crashing gate refuses loudly instead of letting every rule lapse', () => {
  const bad = path.join(tmp, 'crash.js');
  fs.writeFileSync(bad, `require('module').prototype.require = function () { throw new Error('boom'); };`);
  const res = spawnSyncStdinFile('bash', [HOOK], { input: JSON.stringify({ tool_name: 'mcp__claude-code-remote__create_session', tool_input: { model: DISPATCH_SONNET, source_url: CANON, prompt: `BUDGET: 6h\n${REPORT}` } }), encoding: 'utf8', env: envWith(bad) });
  assert.match(JSON.parse(res.stdout).hookSpecificOutput.permissionDecisionReason, /gate .* crashed/);
});

test('a hung Linear read still returns the sync violations within the deadline', async () => {
  const t0 = Date.now();
  const v = await G.allViolations({ tool_input: { model: DISPATCH_OPUS, source_url: CANON, title: 'BRO-11: x', prompt: 'Fix it.' } },
    { env: {}, deadlineMs: 200, getIssue: () => new Promise(() => {}), loadBudget: async () => null });
  assert.ok(Date.now() - t0 < 2000);
  assert.deepEqual(v.map((x) => x.id), ['opus-model-reason', 'budget-missing', 'report-back']);
});

test('OPUS_BUDGET_DISABLED still switches off the Opus cap and card policy, nothing else', async () => {
  const v = await G.allViolations({ tool_input: { model: DISPATCH_OPUS, source_url: CANON, prompt: 'MODEL-REASON: x\nBUDGET: 9h' } },
    { env: { OPUS_BUDGET_DISABLED: '1' }, getIssue: async () => { throw new Error('must not read Linear'); }, loadBudget: async () => null });
  assert.deepEqual(v.map((x) => x.id), ['report-back']);
});

test('the docs state the BUDGET numbers the constants hold', () => {
  const runbook = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'cloud-worker-session-runbook.md'), 'utf8');
  assert.ok(runbook.includes(G.budgetRuleText()), `runbook must say "${G.budgetRuleText()}"`);
  assert.doesNotMatch(runbook, /usually 6h/);
  for (const f of ['docs/cloud-worker-session-runbook.md', '.claude/CLOUD.md']) {
    assert.match(fs.readFileSync(path.join(REPO_ROOT, f), 'utf8'), /session-model\.js BRO-N --create-args/, f);
  }
});

test('with no node on PATH the hook refuses instead of letting every rule lapse', () => {
  const bin = path.join(tmp, 'bin-no-node');
  fs.mkdirSync(bin, { recursive: true });
  for (const t of ['jq', 'cat', 'dirname', 'basename']) {
    const w = String(process.env.PATH).split(':').map((d) => path.join(d, t)).find((f) => fs.existsSync(f));
    if (w && !fs.existsSync(path.join(bin, t))) fs.symlinkSync(w, path.join(bin, t));
  }
  const res = spawnSyncStdinFile('/bin/bash', [HOOK], { input: JSON.stringify({ tool_name: 'mcp__claude-code-remote__create_session', tool_input: { model: DISPATCH_SONNET, source_url: CANON, prompt: `BUDGET: 6h\n${REPORT}` } }), encoding: 'utf8', env: { ...envWith(PRELOAD()), PATH: bin } });
  assert.match(JSON.parse(res.stdout).hookSpecificOutput.permissionDecisionReason, /node is not on PATH/);
});

test('the ported model and url rules match the old jq checks case by case', () => {
  const ids = (ti) => G.syncViolations({ source_url: CANON, prompt: `MODEL-REASON: x\nBUDGET: 3h\n${REPORT}`, ...ti }, {}).map((v) => v.id);
  assert.deepEqual(ids({ model: DISPATCH_SONNET }), []);
  assert.deepEqual(ids({ model: `${DISPATCH_OPUS}[1m]` }), []);
  assert.deepEqual(ids({ model: '' }), ['model-missing']);
  assert.deepEqual(ids({ model: 42 }), ['model-not-full-id']);
  assert.deepEqual(ids({ model: 'claude-fable-5-2' }), ['model-fable']);
  assert.deepEqual(ids({ model: 'mythos' }), ['model-fable']);
  assert.deepEqual(ids({ model: DISPATCH_OPUS, prompt: `BUDGET: 3h\n${REPORT}` }), ['opus-model-reason']);
  // BUDGET range is 1-12 hours.
  assert.deepEqual(ids({ model: DISPATCH_SONNET, prompt: `BUDGET: 13h\n${REPORT}` }), ['budget-missing']);
  assert.deepEqual(ids({ model: DISPATCH_SONNET, prompt: `BUDGET: 0h\n${REPORT}` }), ['budget-missing']);
  assert.deepEqual(ids({ model: DISPATCH_SONNET, prompt: `BUDGET: 12h\n${REPORT}` }), []);
  // A misspelled Broadwayscore url is refused; another repo's url skips the Broadwayscore-only lines.
  for (const u of [`${CANON}.git`, `${CANON}/`, 'https://github.com/thomaspryor/broadwayscore', 'git@github.com:thomaspryor/Broadwayscore.git']) {
    assert.deepEqual(ids({ model: DISPATCH_SONNET, source_url: u, prompt: '' }), ['source-url'], u);
  }
  assert.deepEqual(ids({ model: DISPATCH_SONNET, source_url: 'https://github.com/thomaspryor/BroadwayScorecard-app', prompt: '' }), []);
});

test('--create-args takes exactly one card, refuses --no-card, and refuses a Codex route unless --force-claude', () => {
  assert.equal(sessionModel(['BRO-11', 'BRO-12', '--create-args']).status, 2);
  assert.equal(sessionModel(['--no-card', '--create-args']).status, 2);
  const codex = stub(CARDS, `require(${JSON.stringify(path.join(REPO_ROOT, 'scripts/lib/codex-route.js'))}).decideRoute = async () => ({ route: 'codex', routeReason: 'stub', dispatch: 'node scripts/cloud-dispatch.js codex-runner.yml -f ids=BRO-12 -f limit=1', cards: [] });`);
  const refused = sessionModel(['BRO-12', '--create-args'], codex);
  assert.equal(refused.status, 4, refused.stderr);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /codex-runner\.yml/);
  const forced = sessionModel(['BRO-12', '--create-args', '--force-claude'], codex);
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(hook(JSON.parse(forced.stdout), PRELOAD()), null);
});
