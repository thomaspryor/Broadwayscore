// BRO-10086: the watchdog offers the Mac's single job slot to MAC-ONLY cards before cards a cloud worker can take.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const LEDGER = path.join(os.tmpdir(), `mac-lane-first-ledger-${process.pid}.jsonl`);
process.env.DISPATCH_LEDGER_PATH = LEDGER;
process.once('exit', () => fs.rmSync(LEDGER, { force: true }));

const { macLaneStep, offerSlotToMacLane, lastLaneStartMs, LANE_START_GRACE_MS, LANE_EMPTY_RETRY_MS, BLOCKING_HOLDS } = require('../../scripts/lib/mac-lane-first.js');
const core = require('../../scripts/lib/dispatch-watchdog-core.js');
const flowHealth = require('../../scripts/lib/dispatch-flow-health.js');
const watchdog = require('../../scripts/dispatch-watchdog.js');

const NOW = Date.parse('2026-12-27T16:00:00Z');
const MIN = 60000;
const HIGH = { taskId: 'linear:BRO-1', subject: 'x', priority: 'P1' };
const mkPlan = ({ toDispatch = [HIGH], p01Queue = [HIGH], flags = {} } = {}) => ({ toDispatch, p01Queue, budgets: { globalHoldFlags: flags } });
const step = (o = {}) => macLaneStep({ plan: mkPlan(), limit: 1, freeSlots: 1, nowMs: NOW, env: {}, ...o });
const laneRow = (minAgo, extra = {}) => ({ event: 'drain-parked-dispatch', identifier: 'BRO-9', macOnly: true, ts: new Date(NOW - minAgo * MIN).toISOString(), ...extra });

test('a free slot goes to the Mac lane, with or without High cards queued', () => {
  assert.equal(step(), 'lane');
  assert.equal(step({ plan: mkPlan({ toDispatch: [], p01Queue: [] }) }), 'lane');
});

test('no job limit, no free slot, or switched off: the sweep works as before', () => {
  assert.equal(step({ limit: Infinity, freeSlots: Infinity }), 'sweep');
  assert.equal(step({ freeSlots: 0 }), 'sweep');
  assert.equal(step({ env: { MAC_LANE_FIRST_DISABLED: '1' } }), 'sweep');
});

test('holds that refuse every job stop the lane; the watchdog\'s own spend pacing does not', () => {
  for (const k of BLOCKING_HOLDS) assert.equal(step({ plan: mkPlan({ flags: { [k]: true } }) }), 'sweep', k);
  for (const k of ['dayBudget', 'hourly']) assert.equal(step({ plan: mkPlan({ toDispatch: [], flags: { [k]: true } }) }), 'lane', k);
});

test('an Urgent card goes first, also when a retry sorts ahead of it or it is itself a retry', () => {
  const urgent = { taskId: 'linear:BRO-2', priority: 'P0' };
  assert.equal(step({ plan: mkPlan({ toDispatch: [{ taskId: 'linear:BRO-3', deaths: 1, priority: 'P1' }], p01Queue: [urgent] }) }), 'sweep');
  assert.equal(step({ plan: mkPlan({ toDispatch: [{ ...urgent, deaths: 1 }], p01Queue: [] }) }), 'sweep');
});

test('a retry carries its card\'s priority out of the real planner', () => {
  const T = (m) => new Date(NOW - m * MIN).toISOString();
  const entries = [
    { ts: T(300), event: 'launch', taskId: 'linear:BRO-7', subject: 's', workspaceRef: 'workspace:1' },
    { ts: T(290), event: 'dead', taskId: 'linear:BRO-7', workspaceRef: 'workspace:1' },
  ];
  const card = { id: 'linear:BRO-7', subject: 's', status: 'in_progress', description: '[linear:BRO-7] P0 Now \u00b7 Todo \u00b7 no-category\nbody' };
  const plan = core.planSweep(entries, new Map([[card.id, card]]), { now: NOW });
  assert.equal(plan.retryable[0].priority, 'P0');
});

test('after a start the sweep waits for the job to claim the slot; after an empty try it does not ask again at once', () => {
  assert.equal(step({ lastStartMs: NOW - LANE_START_GRACE_MS + 1 }), 'wait');
  assert.equal(step({ lastStartMs: NOW - LANE_START_GRACE_MS }), 'lane');
  assert.equal(step({ lastEmptyMs: NOW - LANE_EMPTY_RETRY_MS + 1 }), 'sweep');
  assert.equal(step({ lastEmptyMs: NOW - LANE_EMPTY_RETRY_MS }), 'lane');
});

test('lastLaneStartMs reads only Mac-lane starts, never a future row', () => {
  assert.equal(lastLaneStartMs([laneRow(30), laneRow(10), laneRow(2, { macOnly: undefined }), laneRow(-60), { event: 'card-pass', ts: laneRow(1).ts }], NOW), NOW - 10 * MIN);
  assert.equal(lastLaneStartMs([], NOW), null);
});

const offer = (runLane, o = {}) => {
  const state = o.state || {};
  return offerSlotToMacLane(mkPlan(), { state, runLane, readLaneLedger: () => [], limit: () => 1, freeSlots: () => 1, now: () => NOW, env: {}, log: () => {}, ...o }).then((took) => ({ took, state }));
};

test('offer: started, nothing to start, and a failing lane', async () => {
  assert.equal((await offer(async () => ({ dispatched: ['BRO-9'] }))).took, true);
  for (const lane of [async () => ({ dispatched: [] }), async () => { throw new Error('Linear down'); }, async () => undefined]) {
    const { took, state } = await offer(lane);
    assert.equal(took, false);
    assert.equal(state.lastEmptyMs, NOW);
  }
  assert.equal((await offer(async () => ({ dispatched: [] }), { readLaneLedger: () => { throw new Error('unreadable'); } })).took, false);
});

test('offer: a failed board read does not leave the sweep process with a failing exit code', async () => {
  const before = process.exitCode;
  await offer(async () => { process.exitCode = 1; return { dispatched: [] }; });
  assert.equal(process.exitCode, before);
});

test('offer: the heartbeat keeps ticking while the lane works', async () => {
  let ticks = 0;
  await offer(() => new Promise((r) => setTimeout(() => r({ dispatched: [] }), 60)), { onTick: () => { ticks++; }, tickMs: 10 });
  assert.ok(ticks >= 1);
});

const SWEEP_PLAN = {
  ...mkPlan({ toDispatch: [HIGH] }), toPark: [], jobBlocked: [], noLaunchPark: [], retryable: [], awaitingClaim: [], unlandedDone: [], inFlight: [],
  outage: { outage: false }, failureRate: { leaking: false }, recheckFailures: [], alreadyPasses: [],
};

test('the real executeSweep skips toDispatch, and only that, when the lane took the slot', async () => {
  const toDispatch = { [Symbol.iterator]() { throw new Error('toDispatch was read'); } };
  const r = await watchdog.executeSweep({ ...SWEEP_PLAN, toDispatch }, { heartbeat: false, laneTookSlot: async () => true });
  assert.deepEqual(r.dispatched, []);
  await assert.rejects(watchdog.executeSweep({ ...SWEEP_PLAN, toDispatch }, { heartbeat: false, laneTookSlot: async () => false }), /toDispatch was read/);
});

test('six hours of Mac-lane starts do not page "dispatch flow DEAD"', () => {
  const dead = (lane) => flowHealth.isDispatchFlowDead({ liveAutoWorkspaces: 0, launchesLast45m: 1, dispatchableDepth: 3, claimsLastWindow: watchdog.claimsInClaimWindow(NOW, [], lane) });
  assert.equal(dead([laneRow(120)]), false);
  assert.equal(dead([laneRow(7 * 60)]), true);
  assert.equal(dead([]), true);
  assert.equal(watchdog.claimsInClaimWindow(NOW, null, [laneRow(1)]), -1);
});
