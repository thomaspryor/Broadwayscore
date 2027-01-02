// BRO-10086: replays the Mac's real Mac-only starts (2026-12-28 to 2027-01-01). 18 of 37 were refused because the Mac
// was short on disk, each refusal counted against the card, and after three the lane never offered that card again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const drain = require('../../scripts/linear-drain-parked.js');
const { checkPark } = require('../../scripts/lib/attempt-memory.js');
const { macLaneStep, offerSlotToMacLane, LANE_MAX_REFUSED_RUN } = require('../../scripts/lib/mac-lane-first.js');
const { listWorkBranchStatuses } = require('../../scripts/lib/worktree-branch-guard.js');
const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/mac-lane-refusals-2026-12-28.json', import.meta.url), 'utf8'));

const MIN = 60000;
const HOUR = 60 * MIN;
const card = (identifier, comments = []) => ({
  identifier, title: `Card ${identifier}`, priority: 3, state: { type: 'unstarted', name: 'Todo' }, labels: { nodes: [] }, comments: { nodes: comments },
  description: 'MAC-ONLY: needs the iPhone simulator on the Mac Studio.\n\nVERIFY: `node --test scripts/lib/mac-lane-drain.test.mjs`\n',
});
const hashOf = (id) => drain.computeIssueContentHash(card(id));
const startRow = (id, ts) => ({ ts, event: 'drain-parked-dispatch', identifier: id, contentHash: hashOf(id), macOnly: true });

/** The drain's own ledger as it would have grown, hourly tick by hourly tick, up to `until`. */
function replay(until, { ids = null } = {}) {
  const ledger = [];
  const end = Date.parse(until);
  const starts = fixture.starts.filter((s) => !ids || ids.includes(s.id));
  for (let t = Date.parse('2026-12-28T00:07:00Z'); t <= end; t += HOUR) {
    for (const s of starts) if (Date.parse(s.ts) > t - HOUR && Date.parse(s.ts) <= t) ledger.push(startRow(s.id, s.ts));
    ledger.push(...drain.reconcileOutcomes(ledger, fixture.jobs.filter((j) => Date.parse(j.ts) <= t), new Date(t)));
  }
  return ledger;
}

async function runLane(cards, ledger, now, jobs = fixture.jobs) {
  const rows = [...ledger]; const logs = [];
  const r = await drain.main(['--mac-lane'], {
    now: new Date(now), log: (m) => logs.push(m), listOpenIssuesWithDescriptions: async () => cards,
    getIssue: async (id) => cards.find((c) => c.identifier === id), dispatchFn: () => {}, freeJobSlots: () => 1,
    readLedger: () => rows, appendLedger: (e) => rows.push({ ts: new Date(now).toISOString(), ...e }),
    appendLedgerEntry: () => {}, // unused by the drain; ledger-write-isolation.test.mjs wants it in any file that also runs linear-next
    dispatchLedgerEntries: () => jobs.filter((j) => Date.parse(j.ts) <= Date.parse(now)),
  });
  return { ...r, rows, logs: logs.join('\n') };
}

test('what stopped each real start: 18 the Mac itself, 8 a launch guard, 11 ran', () => {
  const outcomes = replay('2027-01-02T04:07:00Z').filter((e) => e.event !== 'drain-parked-dispatch');
  const count = (f) => outcomes.filter(f).length;
  assert.equal(fixture.starts.length, 37);
  assert.equal(count((e) => e.outcomeKind === 'machine-refused'), 18);
  assert.equal(count((e) => e.outcomeKind === 'no-start'), 8);
  assert.equal(count((e) => !e.outcomeKind), 11);
});

// On 2026-12-31 at 21:07 the real run skipped all four: "3 dispatches in a row never started a job".
const REFUSED_BY_DISK = ['BRO-4142', 'BRO-4160', 'BRO-4846', 'BRO-9637'];
test('cards the Mac refused for disk are still offered', async () => {
  const now = '2026-12-31T21:07:00Z';
  const ledger = replay(now, { ids: REFUSED_BY_DISK });
  for (const id of REFUSED_BY_DISK) {
    assert.ok(ledger.filter((e) => e.cardId === id && e.outcomeKind === 'machine-refused').length >= 3, id);
    const r = await runLane([card(id)], ledger, now);
    assert.deepEqual(r.dispatched, [id], r.logs);
  }
});

test('a card the launch guards refused three times is shelved for a day, then tried once more', async () => {
  const last = Date.parse('2026-12-31T11:31:13Z');
  const ledger = [20, 10, 0].map((h) => ({ ts: new Date(last - h * HOUR).toISOString(), event: 'card-fail', cardId: 'BRO-10266', contentHash: hashOf('BRO-10266'), outcomeKind: 'no-start' }));
  const at = (h) => new Date(last + h * HOUR).toISOString();
  assert.deepEqual((await runLane([card('BRO-10266')], ledger, at(23))).dispatched, []);
  assert.deepEqual((await runLane([card('BRO-10266')], ledger, at(25))).dispatched, ['BRO-10266']);
  assert.equal(checkPark(ledger, 'BRO-10266', hashOf('BRO-10266')).parked, true); // other callers: until edited
});

test('a refused start waits 30 minutes, not 6 hours, and is not counted as one of the 20 a day', async () => {
  const t0 = Date.parse('2026-12-31T01:00:00Z');
  const iso = (m) => new Date(t0 + m * MIN).toISOString();
  const refusedJob = (id, m) => ({ ts: iso(m), event: 'job-abandoned', taskId: `linear:${id}`, jobId: `${id}-${m}`, reason: 'disk-pressure: Storage deferred: 25.9 GiB free, 36.0 GiB needed' });
  const one = [startRow('BRO-1', iso(0))];
  const jobs = [refusedJob('BRO-1', 0.1)];
  assert.deepEqual((await runLane([card('BRO-1')], one, iso(20), jobs)).dispatched, []);
  assert.deepEqual((await runLane([card('BRO-1')], one, iso(31), jobs)).dispatched, ['BRO-1']);
  assert.deepEqual((await runLane([card('BRO-1')], one, iso(31), [])).dispatched, []); // no refusal on record: still 6 h
  const many = (n) => Array.from({ length: n }, (_, i) => `BRO-${100 + i}`);
  const day = async (n, refused) => (await runLane([card('BRO-1')], many(n).map((id) => startRow(id, iso(0))), iso(40), refused ? many(n).map((id) => refusedJob(id, 0.1)) : [])).dispatched;
  assert.deepEqual(await day(20, true), ['BRO-1']);
  assert.deepEqual(await day(20, false), []);
  assert.deepEqual(await day(60, true), []); // refused starts are bounded too
});

test('a refused start does not take the outcome of the next attempt', () => {
  const t0 = Date.parse('2026-12-31T01:00:00Z');
  const iso = (m) => new Date(t0 + m * MIN).toISOString();
  const job = (event, m, jobId, extra = {}) => ({ ts: iso(m), event, taskId: 'linear:BRO-1', jobId, ...extra });
  const out = drain.reconcileOutcomes([startRow('BRO-1', iso(0)), startRow('BRO-1', iso(40))], [
    job('job-abandoned', 0.1, 'a', { reason: 'memory-pressure: warn' }), job('job-spawned', 40.1, 'b'), job('job-done', 60, 'b'),
  ], new Date(t0 + 2 * HOUR));
  assert.deepEqual(out.map((e) => [e.judgedDispatchTs, e.event, e.outcomeKind]), [[iso(0), 'card-fail', 'machine-refused'], [iso(40), 'card-pass', undefined]]);
});

test('one refusal belongs to one start: a second start that ran keeps its outcome and its cost', () => {
  const t0 = Date.parse('2026-12-31T01:00:00Z');
  const iso = (s) => new Date(t0 + s * 1000).toISOString();
  const job = (event, s, jobId, extra = {}) => ({ ts: iso(s), event, taskId: 'linear:BRO-1', jobId, ...extra });
  const out = drain.reconcileOutcomes([startRow('BRO-1', iso(0)), startRow('BRO-1', iso(10))], [
    job('job-abandoned', 11, 'b', { reason: 'disk-pressure: x' }), job('job-spawned', 12, 'a'), job('job-failed', 900, 'a', { costUSD: 12 }),
  ], new Date(t0 + 2 * HOUR));
  assert.deepEqual(out.map((e) => [e.outcomeKind, e.usd]), [['machine-refused', 0], [undefined, 12]]);
  // The other way round, one second apart: the first ran, the second was refused.
  const swapped = drain.reconcileOutcomes([startRow('BRO-1', iso(0)), startRow('BRO-1', iso(3))], [
    job('job-spawned', 2, 'a'), job('job-abandoned', 4, 'b', { reason: 'disk-pressure: Mac job limit: a is already running' }), job('job-done', 900, 'a'),
  ], new Date(t0 + 2 * HOUR));
  assert.deepEqual(swapped.map((e) => [e.event, e.outcomeKind]), [['card-pass', undefined], ['card-fail', 'machine-refused']]);
});

test('the auto-fix health check does not read refused launches as jobs that never reported back', () => {
  const { assessAutofixEffectiveness } = require('../../scripts/lib/autofix-effectiveness.js');
  const now = Date.parse('2026-12-31T20:00:00Z');
  const ts = (h) => new Date(now - h * HOUR).toISOString();
  const rows = [5, 6, 7].flatMap((h) => [
    { ts: ts(h), event: 'auto-dispatch', taskId: 'linear:BRO-1' },
    { ts: ts(h - 1), event: 'card-fail', cardId: 'linear:BRO-1', judgedDispatchTs: ts(h), outcomeKind: 'machine-refused' },
  ]);
  const silent = rows.map((r) => (r.event === 'card-fail' ? { ...r, judgedDispatchTs: ts(99) } : r));
  const text = (r) => JSON.stringify(assessAutofixEffectiveness(r, { now }));
  assert.doesNotMatch(text(rows), /DEAD/);
  assert.match(text(silent), /DEAD/); // the alarm itself still works
});

test('a card another session claimed is skipped without spending a start', async () => {
  const now = '2027-01-01T22:07:00Z'; // the real BRO-10086 start, refused 85 minutes after a cloud session claimed it
  const claim = { body: 'Claimed by https://claude.ai/code/session_x at 2027-01-01T20:42Z', createdAt: '2027-01-01T20:42:00Z' };
  const r = await runLane([card('BRO-10086', [claim]), card('BRO-20000')], [], now);
  assert.deepEqual(r.dispatched, ['BRO-20000']);
});

test('refused starts cannot hold the slot: after three in a row the High queue gets its try', async () => {
  const now = Date.parse('2026-12-31T12:00:00Z');
  const HIGH = { taskId: 'linear:BRO-1', priority: 'P1' };
  const plan = { toDispatch: [HIGH], p01Queue: [HIGH], budgets: { globalHoldFlags: {} } };
  const step = (o) => macLaneStep({ plan, limit: 1, freeSlots: 1, nowMs: now, env: {}, ...o });
  assert.equal(step({ refusedRun: LANE_MAX_REFUSED_RUN - 1 }), 'lane');
  assert.equal(step({ refusedRun: LANE_MAX_REFUSED_RUN }), 'sweep');
  assert.equal(step({ refusedRun: LANE_MAX_REFUSED_RUN, plan: { ...plan, toDispatch: [] } }), 'lane');
  const iso = (m) => new Date(now - m * MIN).toISOString();
  const offered = async (claimMinAgo) => {
    let asked = false;
    await offerSlotToMacLane(plan, {
      state: {}, limit: () => 1, freeSlots: () => 1, now: () => now, env: {}, log: () => {},
      readLaneLedger: () => [50, 40, 30].map((m) => startRow('BRO-4142', iso(m))),
      readDispatchLedger: () => [{ event: 'watchdog-redispatch', taskId: 'linear:BRO-1', ts: iso(claimMinAgo) }],
      runLane: async () => { asked = true; return { dispatched: [] }; },
    });
    return asked;
  };
  assert.equal(await offered(60), false); // three refusals since the last High claim
  assert.equal(await offered(35), true); // only one since
});

test('a branch blocks its card only while its work is neither on main nor saved on origin', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-lane-branch-'));
  const origin = path.join(root, 'origin.git'); const dir = path.join(root, 'work');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  const git = (...args) => execFileSync('git', args, { cwd: fs.existsSync(dir) ? dir : root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const commit = (file, text, msg) => { fs.writeFileSync(path.join(dir, file), text); git('add', file); git('commit', '-qm', msg); };
  const look = (id) => listWorkBranchStatuses(`linear:${id}`, { repoDir: dir })[0];
  try {
    git('init', '-q', '--bare', '-b', 'main', origin);
    for (const [k, v] of [['gc.auto', '0'], ['gc.autoDetach', 'false'], ['maintenance.auto', 'false'], ['receive.autogc', 'false']]) git('-C', origin, 'config', k, v);
    git('init', '-q', '-b', 'main', dir);
    git('remote', 'add', 'origin', origin);
    commit('a.txt', 'one\n', 'base');
    git('push', '-q', 'origin', 'main');

    // BRO-8827's shape: landed, but the rebase resolved a conflict, so the patch differs from the branch's.
    git('checkout', '-qb', 'job/linear-BRO-8827-x');
    commit('a.txt', 'two\n', 'BRO-8827: review fixes');
    git('checkout', '-q', 'main');
    commit('a.txt', 'one\nother\n', 'someone else');
    commit('a.txt', 'two\nother\n', 'BRO-8827: review fixes');
    git('push', '-q', 'origin', 'main');
    assert.match(git('cherry', 'origin/main', 'job/linear-BRO-8827-x'), /^\+/);
    assert.deepEqual([look('BRO-8827').status, look('BRO-8827').unlandedCommits], ['landed', []]);

    // BRO-10266's shape: the job died, its commit is saved on origin.
    git('checkout', '-qb', 'job/linear-BRO-10266-x');
    commit('b.txt', 'work\n', 'fix (BRO-10266)');
    assert.equal(look('BRO-10266').savedRef, undefined);
    assert.equal(look('BRO-10266').unlandedCommits.length, 1);
    git('push', '-q', 'origin', 'HEAD:refs/heads/parked/job/linear-BRO-10266-x');
    assert.equal(look('BRO-10266').savedRef, 'parked/job/linear-BRO-10266-x');
    commit('b.txt', 'more\n', 'a resumed job goes on (BRO-10266)');
    assert.equal(look('BRO-10266').savedRef, undefined); // not saved yet: blocks as before
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('linear-next starts a card whose earlier work is saved, and tells the worker where it is', () => {
  const run = (branch) => spawnSync(process.execPath, ['-e', `
    const { main } = require('./scripts/linear-next.js');
    const issue = { id: 'u', identifier: 'BRO-10266', title: 'Mac disk', priority: 2, state: { id: 't', name: 'Todo', type: 'unstarted' },
      description: '## Acceptance criteria\\n\`node --test tests/unit/mac-lane-refusal-replay.test.mjs\`', labels: { nodes: [] }, comments: { nodes: [] } };
    main(['--id', 'BRO-10266', '--headless'], {
      getIssue: async () => issue, readLedgerEntries: () => [], appendLedgerEntry: () => {},
      runJobFn: async (o) => { console.error('SEED<' + o.prompt + '>'); return { ok: true, jobId: 'j', logFile: null, headlessOutcome: 'done' }; },
      cmuxAvailable: () => false, listWorkspaces: () => [], isDoneTitle: () => false, claudeAliveIn: () => false, terminalSurfaceAliveIn: () => false,
      listOpenIssuesWithDescriptions: async () => [], loadNotionMirrorTasks: () => [], acquireDispatchClaim: () => true, releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [${JSON.stringify(branch)}],
      linear: { createComment: async () => {}, getTeam: async () => ({ states: [] }), getIssue: async () => issue, updateIssue: async () => {}, TEAM_KEY: 'BRO' },
    });`], { cwd: path.join(import.meta.dirname, '..', '..'), encoding: 'utf8', timeout: 15000 }).stderr;
  const branch = { name: 'job/linear-BRO-10266-x', unlandedCommits: ['abc fix'] };
  assert.match(run({ ...branch, savedRef: 'parked/job/linear-BRO-10266-x' }), /SEED<[\s\S]*EARLIER WORK[\s\S]*origin\/parked\/job\/linear-BRO-10266-x/);
  const refused = run(branch);
  assert.match(refused, /already carry unlanded work/);
  assert.doesNotMatch(refused, /SEED</);
});
