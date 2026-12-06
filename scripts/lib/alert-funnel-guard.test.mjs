// BRO-8794 class guard: one card per alert condition.
//
// (1) Behaviour, through the real createLinearIssue() with a stubbed client:
//     the same condition filed twice makes ONE card plus a note; a recurrence
//     after Done reopens the card; a canceled card is never reopened; a failed
//     lookup still files, and is counted.
// (2) Wiring: the repeat filers (alert router, tour routing, digest-autofix,
//     posthog missing-show) hand the funnel a condition key, and nothing files
//     through the Linear create API outside the funnel.
//
// Reverting the funnel (conditionKey ignored in linear-issue-create.js) or any
// filer's key turns this red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');

// recordCreated() appends to the intake ledger: keep it out of data/audit.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alert-funnel-'));
  process.env.INTAKE_LEDGER_PATH = path.join(dir, 'intake-ledger.jsonl');
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
}
delete process.env.GITHUB_ACTIONS;

const linearClient = require('./linear-client.js');
const funnel = require('./linear-issue-create.js');
const alertKey = require('./alert-key.js');

const STATES = [
  { id: 'backlog-1', name: 'Backlog', type: 'backlog' },
  { id: 'todo-1', name: 'Todo', type: 'unstarted' },
  { id: 'progress-1', name: 'In Progress', type: 'started' },
  { id: 'done-1', name: 'Done', type: 'completed' },
  { id: 'canceled-1', name: 'Canceled', type: 'canceled' },
];

/** A fake board: issues live in memory; the key lookup matches description text like Linear does. */
function fakeBoard(seed = []) {
  const issues = [...seed];
  const calls = { create: 0, comments: [], updates: [] };
  let n = 9000;
  const client = {
    async findIssuesByAlertKey(line) { return issues.filter((i) => String(i.description || '').includes(line)); },
    async createIssue(input) {
      calls.create++;
      const issue = { id: `id-${++n}`, identifier: `BRO-${n}`, title: input.title, description: input.description, updatedAt: new Date().toISOString(), state: STATES.find((s) => s.id === input.stateId) };
      issues.push(issue);
      return issue;
    },
    async addComment(id, body) { calls.comments.push({ id, body }); },
    async updateIssue(id, input) {
      calls.updates.push({ id, input });
      const i = issues.find((x) => x.id === id);
      if (i && input.stateId) i.state = STATES.find((s) => s.id === input.stateId);
      return { success: true };
    },
  };
  return { client, calls, issues };
}

async function withTeam(fn) {
  const real = linearClient.getTeam;
  linearClient.getTeam = async () => ({ id: 'team-1', states: { nodes: STATES } });
  try { return await fn(); } finally { linearClient.getTeam = real; }
}

const KEY = 'tour-candidate:a-christmas-carol-2022';
const PARK = 'Auto-filed by owner-alert-router (condition: x); parked for triage.';
const file = (client, extra = {}) => funnel.createLinearIssue({
  title: 'Tour candidate: A Christmas Carol national tour',
  description: 'The tour appears again.',
  park: PARK,
  dedupeOptOut: 'alert-router',
  conditionKey: KEY,
  client,
  ...extra,
});

test('the same condition filed twice makes one card and one note', async () => {
  const { client, calls } = fakeBoard();
  await withTeam(async () => {
    const first = await file(client);
    const second = await file(client);
    assert.equal(calls.create, 1, 'a second filing of the same condition must not open a second card');
    assert.equal(second.issue.identifier, first.issue.identifier);
    assert.equal(second.reused, true);
    assert.equal(calls.comments.length, 1);
    // resolved-alert-card-sweep.js skips this prefix; any other prefix blocks the sweep.
    assert.match(calls.comments[0].body, /^Filed again on /);
  });
});

test('the condition key wins over a dedupeOptOut and over a changed title', async () => {
  const { client, calls } = fakeBoard();
  await withTeam(async () => {
    await file(client);
    await file(client, { title: 'Tour candidate: A Christmas Carol (2026 leg)', dedupeOptOut: 'digest-autofix' });
    assert.equal(calls.create, 1);
  });
});

test('a recurrence after Done reopens the card instead of filing a new one', async () => {
  const token = alertKey.alertKeyToken(KEY);
  const done = { id: 'id-done', identifier: 'BRO-100', title: 't', description: `old\n\n${alertKey.keyLine(token)}`, updatedAt: new Date().toISOString(), completedAt: new Date().toISOString(), state: STATES[3] };
  const { client, calls } = fakeBoard([done]);
  await withTeam(async () => {
    const r = await file(client);
    assert.equal(calls.create, 0);
    assert.equal(r.reopened, true);
    assert.equal(r.issue.identifier, 'BRO-100');
    // A parked filing reopens to Backlog; a dispatch filing reopens to Todo.
    assert.deepEqual(calls.updates[0], { id: 'id-done', input: { stateId: 'backlog-1' } });
    assert.match(calls.comments[0].body, /^Filed again on /);
  });
});

test('a canceled card is never reopened; the new card names it', async () => {
  const token = alertKey.alertKeyToken(KEY);
  const canceled = { id: 'id-c', identifier: 'BRO-101', title: 't', description: alertKey.keyLine(token), updatedAt: new Date().toISOString(), state: STATES[4] };
  const { client, calls, issues } = fakeBoard([canceled]);
  await withTeam(async () => {
    await file(client);
    assert.equal(calls.create, 1);
    assert.equal(calls.updates.length, 0);
    assert.match(issues[1].description, /Previous card for this condition: BRO-101/);
  });
});

test('Linear-escaped key lines still match (BRO-4623)', () => {
  const token = alertKey.alertKeyToken(KEY);
  assert.ok(alertKey.carriesToken(`x\n\nALERT\\-KEY: ${token}`, token));
  assert.ok(!alertKey.carriesToken(`ALERT-KEY: ${token}0`, token), 'a longer token is a different key');
});

test('a failed key lookup still files the card, and is counted', async () => {
  const { client, calls } = fakeBoard();
  client.findIssuesByAlertKey = async () => { throw new Error('HTTP 429'); };
  const before = funnel.keyLookupFailureCount();
  const errs = [];
  const realErr = console.error;
  console.error = (m) => errs.push(String(m));
  try {
    await withTeam(() => file(client));
  } finally { console.error = realErr; }
  assert.equal(calls.create, 1);
  assert.equal(funnel.keyLookupFailureCount(), before + 1);
  assert.ok(errs.some((m) => /LOOKUP-FAILED/.test(m)));
});

// ---- wiring -----------------------------------------------------------------
const src = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('the alert router hands the funnel a condition key', () => {
  const s = src('scripts/lib/owner-alert-router.js');
  const call = s.slice(s.indexOf('await createLinearIssue({'), s.indexOf('await createLinearIssue({') + 900);
  assert.match(call, /conditionKey: cardKey \|\| conditionKey/);
});

test('tour routing keys the card on the tour, not the dated row', () => {
  assert.match(src('scripts/route-tour-candidates.js'), /cardKey: `tour-candidate:\$\{candidateBaseKey\(c\)\}`/);
});

test('digest-autofix files keyed, and worker rows go to Todo', () => {
  const s = src('scripts/lib/digest-autofix.js');
  assert.match(s, /'--condition-key', digestRowConditionKey\(title\)/);
  assert.doesNotMatch(s, /dispatches via linear-next separately/, 'the "dispatches separately" park reason is retired');
  assert.match(src('scripts/linear-brain.js'), /conditionKey: typeof args\['condition-key'\]/);
});

test('posthog missing-show cards are keyed per show', () => {
  assert.match(src('scripts/posthog-friction-analyzer.js'), /conditionKey: `missing-show:\$\{!show\.market .*\$\{show\.canonical_title\}`/);
});

test('nothing calls the Linear create API outside the funnel', () => {
  // Exits non-zero, naming the file, on a raw issueCreate / api.linear.app outside its allowlist.
  execFileSync('node', [path.join(ROOT, 'scripts', 'audit-linear-issuecreate-chokepoint.js')], { cwd: ROOT, stdio: 'pipe' });
});

test('the lookup searches on the bare token, so an escaped ALERT\\-KEY line is still found', async () => {
  const token = alertKey.alertKeyToken(KEY);
  const escaped = { id: 'id-e', identifier: 'BRO-102', title: 't', description: `x\n\nALERT\\-KEY: ${token}`, updatedAt: new Date().toISOString(), state: STATES[1] };
  const { client, calls } = fakeBoard([escaped]);
  await withTeam(async () => {
    const r = await file(client);
    assert.equal(calls.create, 0);
    assert.equal(r.issue.identifier, 'BRO-102');
  });
});

test('a dispatch filing that lands on a parked card moves it to Todo', async () => {
  const { client, calls } = fakeBoard();
  await withTeam(async () => {
    const first = await file(client);
    assert.equal(first.issue.state.type, 'backlog');
    const second = await file(client, { park: undefined, dispatch: true, notes: 'x' });
    assert.equal(calls.create, 1);
    assert.equal(second.issue.state.name, 'Todo');
    assert.deepEqual(calls.updates.at(-1), { id: first.issue.id, input: { stateId: 'todo-1' } });
  });
});

test('linear-brain create accepts --condition-key (digest-autofix passes it)', () => {
  const brain = require('../linear-brain.js');
  assert.ok(brain.LINEAR_BRAIN_FLAGS.create.includes('condition-key'), 'an undeclared flag is refused as unknown at runtime');
});
