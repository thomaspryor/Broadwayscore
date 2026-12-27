import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createBroadcastDispatcher, dispatchArgs, WORKFLOW, MIN_GAP_MS } = require('./broadcast-dispatch.js');

const exits = [];
function harness() {
  let t = 1_000_000; const calls = []; const timers = [];
  const d = createBroadcastDispatcher({
    exec: (cmd, args) => { calls.push([cmd, args]); },
    now: () => t,
    setTimer: (fn, ms) => { const h = { fn, ms, cleared: false }; timers.push(h); return h; },
    clearTimer: (h) => { h.cleared = true; },
    log: () => {},
    registerExit: (fn) => { exits.push(fn); },
  });
  return { exits, d, calls, timers, advance: (ms) => { t += ms; } };
}

test('first batch dispatches at once with lookback only (never send_to / create_draft)', () => {
  const { d, calls } = harness();
  assert.deepEqual(d.trigger({ show: 'inter-alia-2026' }), { dispatched: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1].slice(0, 3), ['workflow', 'run', WORKFLOW]);
  assert.ok(!calls[0][1].join(' ').match(/send_to|create_draft|force_broadcast/));
  assert.ok(dispatchArgs().includes('lookback_days=2'));
});

test('batches inside the gap collapse into one trailing dispatch', () => {
  const { d, calls, timers, advance } = harness();
  d.trigger({}); advance(60_000);
  assert.equal(d.trigger({}).queued, true);
  assert.equal(d.trigger({}).coalesced, true);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, MIN_GAP_MS - 60_000);
  advance(timers[0].ms); timers[0].fn();
  assert.equal(calls.length, 2);
});

test('flush fires a queued dispatch once; a later batch after the gap dispatches again', () => {
  const { d, calls, timers, advance } = harness();
  d.trigger({}); advance(1000); d.trigger({});
  assert.equal(d.flush(), true); assert.equal(timers[0].cleared, true);
  assert.equal(d.flush(), false);
  assert.equal(calls.length, 2);
  advance(MIN_GAP_MS); assert.equal(d.trigger({}).dispatched, true);
});

test('a failing gh never throws', () => {
  const d = createBroadcastDispatcher({ exec: () => { throw new Error('boom'); }, log: () => {}, registerExit: () => {} });
  assert.doesNotThrow(() => d.trigger({}));
  assert.equal(d.dispatches()[0].ok, false);
});

test('a failed dispatch does not consume the gap: the next batch retries at once', () => {
  let fail = true; const calls = [];
  const d = createBroadcastDispatcher({ exec: () => { calls.push(1); if (fail) throw new Error('boom'); }, now: () => 5_000_000, log: () => {}, registerExit: () => {} });
  d.trigger({}); fail = false;
  assert.deepEqual(d.trigger({}), { dispatched: true });
  assert.equal(calls.length, 2);
});

test('a queued trailing dispatch is flushed on process exit and its timer is unref-ed', () => {
  const { d, calls, exits, advance } = harness();
  let unref = false;
  const d2 = createBroadcastDispatcher({ exec: (c, a) => calls.push([c, a]), now: () => 9_000_000, setTimer: () => ({ unref() { unref = true; } }), clearTimer() {}, log: () => {}, registerExit: (fn) => exits.push(fn) });
  d2.trigger({}); d2.trigger({});
  assert.equal(unref, true);
  const before = calls.length;
  exits[exits.length - 1]();
  assert.equal(calls.length, before + 1);
  void d; void advance;
});
