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

const { macLaneStep, offerSlotToMacLane, lastLaneStartMs, laneLaunchesSince, LANE_START_GRACE_MS, LANE_EMPTY_RETRY_MS, LANE_MAX_REFUSED_RUN } = require('../../scripts/lib/mac-lane-first.js');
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
  assert.equal(step({ freeSlots: 0, limit: Infinity }), 'sweep');
  assert.equal(step({ env: { MAC_LANE_FIRST_DISABLED: '1' } }), 'sweep');
});

test('no free slot under the limit: start nothing, also when it was filled after the plan was made', () => {
  assert.equal(step({ freeSlots: 0 }), 'wait');
});

test('every global hold stops the lane except the watchdog\'s own pacing', () => {
  const T = (m) => new Date(NOW - m * MIN).toISOString();
  const real = Object.keys(core.planSweep([{ ts: T(9), event: 'launch', taskId: 'linear:BRO-8' }], new Map(), { now: NOW }).budgets.globalHoldFlags);
  assert.ok(real.includes('spendHalt') && real.includes('claimOutage') && real.length >= 10);
  for (const k of real) {
    const want = k === 'dayBudget' || k === 'hourly' ? 'lane' : 'sweep';
    assert.equal(step({ plan: mkPlan({ toDispatch: [], flags: { [k]: true } }) }), want, k);
  }
});

test('an Urgent card goes ahead of the lane wherever it is queued, unless the sweep cannot start it', () => {
  const urgent = { taskId: 'linear:BRO-20', priority: 'P0' };
  const retry = { taskId: 'linear:BRO-10', deaths: 1, priority: 'P1' };
  assert.equal(step({ plan: mkPlan({ toDispatch: [retry], p01Queue: [urgent] }) }), 'sweep');
  assert.equal(step({ plan: { ...mkPlan({ toDispatch: [retry], p01Queue: [] }), retryable: [retry, { ...urgent, deaths: 1 }] } }), 'sweep');
  // Day budget spent: toDispatch is empty, so holding the lane back would only idle the slot.
  assert.equal(step({ plan: mkPlan({ toDispatch: [], p01Queue: [urgent], flags: { dayBudget: true } }) }), 'lane');
});

test('High cards and Mac-only cards take turns', () => {
  const lastStartMs = NOW - 60 * MIN;
  assert.equal(step({ lastStartMs, lastClaimMs: NOW - 120 * MIN }), 'sweep');
  assert.equal(step({ lastStartMs, lastClaimMs: null }), 'sweep');
  assert.equal(step({ lastStartMs, lastClaimMs: NOW - 30 * MIN }), 'lane');
  assert.equal(step({ lastStartMs, lastClaimMs: NOW - 120 * MIN, plan: mkPlan({ toDispatch: [] }) }), 'lane');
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
  assert.equal(step({ lastStartMs: NOW - LANE_START_GRACE_MS, plan: mkPlan({ toDispatch: [] }) }), 'lane');
  assert.equal(step({ lastEmptyMs: NOW - LANE_EMPTY_RETRY_MS + 1 }), 'sweep');
  assert.equal(step({ lastEmptyMs: NOW - LANE_EMPTY_RETRY_MS }), 'lane');
});

test('lastLaneStartMs reads only Mac-lane starts, never a future row', () => {
  assert.equal(lastLaneStartMs([laneRow(30), laneRow(10), laneRow(2, { macOnly: undefined }), laneRow(-60), { event: 'card-pass', ts: laneRow(1).ts }], NOW), NOW - 10 * MIN);
  assert.equal(lastLaneStartMs([], NOW), null);
});

const offer = (runLane, o = {}) => {
  const state = o.state || {};
  return offerSlotToMacLane(mkPlan(), { state, runLane, readLaneLedger: () => [], readDispatchLedger: () => [], limit: () => 1, freeSlots: () => 1, now: () => NOW, env: {}, log: () => {}, ...o }).then((took) => ({ took, state }));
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

test('offer: the slot was filled while the board was read, or the lane hangs: start nothing', async () => {
  let slots = 1;
  assert.equal((await offer(async () => { slots = 0; return { dispatched: [] }; }, { freeSlots: () => slots })).took, true);
  let isCancelled;
  assert.equal((await offer((c) => { isCancelled = c; assert.equal(c(), false); return new Promise(() => {}); }, { timeoutMs: 20 })).took, true);
  assert.equal(isCancelled(), true); // a late board read can no longer start a card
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

test('a refused start is not the lane\'s turn: the next free slot is offered to the lane again', async () => {
  const launch = (minAgo) => ({ event: 'launch', taskId: 'linear:BRO-9', ts: new Date(NOW - minAgo * MIN).toISOString() });
  const claim = { event: 'watchdog-redispatch', taskId: 'linear:BRO-1', ts: new Date(NOW - 90 * MIN).toISOString() };
  const tookTurn = async (laneRows, jobRows) => {
    let asked = 0;
    await offer(async () => { asked++; return { dispatched: ['BRO-8'] }; }, { readLaneLedger: () => laneRows, readDispatchLedger: () => jobRows });
    return asked === 1;
  };
  assert.equal(await tookTurn([laneRow(30)], [claim]), true); // spawned, never launched
  assert.equal(await tookTurn([laneRow(30)], [claim, launch(300)]), true); // only an older launch of the same card
  assert.equal(await tookTurn([laneRow(30)], [claim, launch(29)]), false); // launched: the sweep's turn
  const job = (event, minAgo) => ({ ...launch(minAgo), event });
  assert.equal(await tookTurn([laneRow(30)], [claim, launch(29), job('job-abandoned', 28)]), true); // the runner refused it: disk, memory, login
  assert.equal(await tookTurn([laneRow(30)], [claim, launch(29), job('job-spawned', 28), job('job-abandoned', 20)]), false); // it ran
  assert.equal(await tookTurn([laneRow(30)], [claim, launch(29), job('job-failed', 28)]), true); // no worktree, so no worker
  assert.equal(await tookTurn([laneRow(80)], [claim, launch(20), job('job-spawned', 19)]), true); // someone else's later launch
  assert.equal(await tookTurn([laneRow(2)], [claim]), false); // may still be starting
});

test('a lane whose every card is refused cannot starve the High queue', async () => {
  const MAC_CARDS = 6;
  const state = {}; const laneRows = [];
  let t = NOW; let sweptAt = null;
  while (sweptAt === null && t < NOW + 6 * 60 * MIN) {
    const took = await offerSlotToMacLane(mkPlan(), {
      state, limit: () => 1, freeSlots: () => 1, now: () => t, env: {}, log: () => {},
      readLaneLedger: () => laneRows, readDispatchLedger: () => [],
      runLane: async () => { // each card cools down after one try, as in the real drain
        if (laneRows.length >= MAC_CARDS) return { dispatched: [] };
        const row = laneRow(0, { identifier: `BRO-${100 + laneRows.length}`, ts: new Date(t).toISOString() });
        laneRows.push(row);
        return { dispatched: [row.identifier] };
      },
    });
    if (!took) sweptAt = t;
    t += 90 * 1000;
  }
  assert.equal(laneRows.length, LANE_MAX_REFUSED_RUN); // then the High queue, with cards still to offer
  assert.ok(sweptAt !== null && sweptAt - NOW <= 20 * MIN, `first High card after ${(sweptAt - NOW) / MIN} min`);
});

const SWEEP_PLAN = {
  ...mkPlan({ toDispatch: [HIGH] }), toPark: [], jobBlocked: [], noLaunchPark: [], retryable: [], awaitingClaim: [], unlandedDone: [], inFlight: [],
  outage: { outage: false }, failureRate: { leaking: false }, recheckFailures: [], alreadyPasses: [],
};

test('the real executeSweep skips toDispatch, and only that, when the lane took the slot', async () => {
  const toDispatch = { [Symbol.iterator]() { throw new Error('toDispatch was read'); } };
  const r = await watchdog.executeSweep({ ...SWEEP_PLAN, toDispatch }, { heartbeat: false, memoryPass: async () => {}, recoverPressure: () => {}, laneTookSlot: async () => true });
  assert.deepEqual(r.dispatched, []);
  await assert.rejects(watchdog.executeSweep({ ...SWEEP_PLAN, toDispatch }, { heartbeat: false, memoryPass: async () => {}, recoverPressure: () => {}, laneTookSlot: async () => false }), /toDispatch was read/);
});

test('Mac-only cards that launched count as work; one whose launch was refused does not', () => {
  const launch = (minAgo) => ({ event: 'launch', taskId: 'linear:BRO-9', ts: new Date(NOW - minAgo * MIN).toISOString() });
  const dead = (lane, ledger) => flowHealth.isDispatchFlowDead({ liveAutoWorkspaces: 0, launchesLast45m: 1, dispatchableDepth: 3, claimsLastWindow: watchdog.claimsInClaimWindow(NOW, ledger, lane) });
  assert.equal(dead([laneRow(120)], [launch(119)]), false);
  assert.equal(dead([laneRow(120)], []), true);
  assert.equal(dead([laneRow(120)], [launch(300)]), true); // an older launch of the same card
  assert.equal(dead([laneRow(7 * 60)], [launch(7 * 60 - 1)]), true);
  assert.equal(watchdog.claimsInClaimWindow(NOW, null, [laneRow(1)]), -1);
  assert.equal(laneLaunchesSince(null, null, 0, NOW), 0);
});

test('the real drain in lane mode: starts a Mac-only card and journals it, reads comments only for Mac-only cards, starts nothing once cancelled', async () => {
  const drain = require('../../scripts/linear-drain-parked.js');
  const mk = (n, description) => ({ identifier: `BRO-${n}`, title: `Card ${n}`, priority: 3, state: { type: 'unstarted', name: 'Todo' }, labels: { nodes: [] }, comments: { nodes: [] }, description });
  const VERIFY = '\n\nVERIFY: `node --test scripts/lib/mac-lane-drain.test.mjs`\n';
  const cards = [
    mk(1, `MAC-ONLY: needs the iPhone simulator on the Mac Studio.${VERIFY}`),
    mk(2, `PARKED: Auto-filed by owner-alert-router (condition: x); parked for triage.${VERIFY}`),
  ];
  const run = async (isCancelled) => {
    const read = []; const started = []; const rows = [];
    const r = await drain.main(['--mac-lane'], {
      log: () => {}, isCancelled, listOpenIssuesWithDescriptions: async () => cards,
      getIssue: async (id) => { read.push(id); return cards.find((c) => c.identifier === id); },
      dispatchFn: (id) => started.push(id), readLedger: () => [], appendLedger: (e) => rows.push(e), dispatchLedgerEntries: () => [], freeJobSlots: () => 1,
    });
    return { r, read, started, rows };
  };
  const ok = await run();
  assert.deepEqual(ok.read, ['BRO-1']);
  assert.deepEqual(ok.r.dispatched, ['BRO-1']);
  assert.deepEqual(ok.started, ['linear:BRO-1']);
  assert.ok(ok.rows[0].macOnly && ok.rows[0].identifier === 'BRO-1'); // what lastLaneStartMs reads back
  const late = await run(() => true);
  assert.deepEqual([late.r.dispatched, late.started, late.rows], [[], [], []]);
});
