// BRO-9725: the daily autofix canary must wait for a free Mac job slot
// (BRO-9649 one-job limit) instead of dispatching into a refusal, and must not
// use up its daily attempt while it waits.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const canary = createRequire(import.meta.url)('./autofix-canary.js');
const { runAutofixCanary, retryWaitingCanary, foldCanaryStage, assessCanaryRow, readJsonlLedger, SLOT_WAIT_EVENT } = canary;

const NOW = new Date('2026-12-21T12:31:00Z');
const LATER = new Date('2026-12-21T15:05:00Z');
const NEXT_DAY = new Date('2026-12-22T00:05:00Z');

function harness(slotsRef) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canary-slot-'));
  const calls = { file: [], dispatch: [] };
  const deps = {
    ledgerPath: path.join(dir, 'ledger.jsonl'),
    freeJobSlotsFn: () => slotsRef.value,
    fileCardFn: (title) => { calls.file.push(title); return { ok: true, identifier: 'BRO-1' }; },
    dispatchFn: (taskId, _log, _delay, _model, opts) => { calls.dispatch.push(taskId); calls.opts = opts; },
  };
  return { deps, calls, ledger: () => readJsonlLedger(deps.ledgerPath) };
}

const run = (deps, now) => runAutofixCanary({ now, deps, loadTasksFn: () => [], log: () => {} });

test('freeJobSlots 0: nothing filed or dispatched, one slot-wait row, daily attempt kept', () => {
  const slots = { value: 0 };
  const h = harness(slots);
  const r = run(h.deps, NOW);
  assert.equal(r.filed, false);
  assert.equal(r.reason, 'waiting for a free job slot');
  assert.deepEqual([h.calls.file, h.calls.dispatch], [[], []]);
  assert.deepEqual(h.ledger().map((e) => e.event), [SLOT_WAIT_EVENT]);
  // A rerun (manual digest) and reconcile ticks while still full add nothing.
  run(h.deps, NOW);
  assert.equal(retryWaitingCanary({ now: LATER, deps: h.deps }).acted, false);
  assert.deepEqual(h.ledger().map((e) => e.event), [SLOT_WAIT_EVENT]);
  assert.deepEqual([h.calls.file, h.calls.dispatch], [[], []]);
});

test('freeJobSlots 0 then 1: the later reconcile pass files + dispatches exactly once', () => {
  const slots = { value: 0 };
  const h = harness(slots);
  run(h.deps, NOW);
  slots.value = 1;
  const r = retryWaitingCanary({ now: LATER, deps: h.deps });
  assert.equal(r.acted, true);
  assert.equal(r.dispatched, true);
  assert.deepEqual(h.calls.dispatch, ['linear:BRO-1']);
  // The retry path keeps both dispatch waivers (BRO-2499, BRO-3060).
  assert.deepEqual(h.calls.opts, { allowAutofixFiled: true, allowAutomationParked: true });
  assert.equal(h.calls.file.length, 1);
  assert.deepEqual(h.ledger().map((e) => e.event), [SLOT_WAIT_EVENT, 'card-filed']);
  // Next tick: already filed, no second dispatch.
  assert.equal(retryWaitingCanary({ now: LATER, deps: h.deps }).acted, false);
  assert.equal(h.calls.dispatch.length, 1);
  // And the folded stage is a real filed canary, not slot-wait.
  assert.equal(foldCanaryStage({ dateStr: '2026-12-21', canaryLedgerEntries: h.ledger(), dispatchLedgerEntries: [] }).stage, 'card-filed');
});

test('freeJobSlots 1 at the morning run: dispatches immediately, no slot-wait row', () => {
  const h = harness({ value: 1 });
  const r = run(h.deps, NOW);
  assert.equal(r.dispatched, true);
  assert.deepEqual(h.ledger().map((e) => e.event), ['card-filed']);
  assert.equal(retryWaitingCanary({ now: LATER, deps: h.deps }).reason, 'nothing waiting');
});

test('retry is same UTC day only; a day that never got a slot is a warn, not a canary-fail', () => {
  const slots = { value: 0 };
  const h = harness(slots);
  run(h.deps, NOW);
  slots.value = 1;
  assert.equal(retryWaitingCanary({ now: NEXT_DAY, deps: h.deps }).acted, false);
  assert.deepEqual(h.calls.dispatch, []);
  assert.equal(foldCanaryStage({ dateStr: '2026-12-21', canaryLedgerEntries: h.ledger(), dispatchLedgerEntries: [] }).stage, 'slot-wait');
  const row = assessCanaryRow({ canaryLedgerEntries: h.ledger(), dispatchLedgerEntries: [], now: NEXT_DAY });
  assert.equal(row.status, 'warn');
  assert.match(row.message, /free job slot/);
  // The next morning's run must not resolve yesterday's slot-wait into a
  // canary-fail (no card, no marker to check).
  slots.value = 0;
  run(h.deps, new Date('2026-12-22T12:31:00Z'));
  assert.equal(h.ledger().some((e) => e.event === 'canary-fail'), false);
});

test('retry stops after a filing failure instead of hitting Linear every tick', () => {
  const slots = { value: 0 };
  const h = harness(slots);
  run(h.deps, NOW);
  slots.value = 1;
  h.deps.fileCardFn = () => { h.calls.file.push('x'); return { ok: false }; };
  assert.equal(retryWaitingCanary({ now: LATER, deps: h.deps }).acted, false);
  assert.equal(retryWaitingCanary({ now: LATER, deps: h.deps }).reason, 'filing failed today');
  assert.equal(h.calls.file.length, 1);
});

// BRO-9725 class guard: the red-then-green run of this file against the
// pre-fix module (which ignored injected deps) reached the REAL
// dispatchDetached and launched a real headless job. digest-autofix now
// refuses node's real spawn under any test run.
test('dispatchDetached refuses a real spawn from a test process', () => {
  const da = createRequire(import.meta.url)('./digest-autofix.js');
  assert.equal(da.isRealSpawnUnderTest(createRequire(import.meta.url)('child_process').spawn, true), true);
  assert.equal(da.isRealSpawnUnderTest((...a) => a, true), false, 'stubbed spawn stays allowed');
  assert.equal(da.isRealSpawnUnderTest(createRequire(import.meta.url)('child_process').spawn, false), false, 'production unaffected');
  assert.throws(() => da.dispatchDetached('linear:BRO-1', () => {}, 0, null), /refusing real dispatch/);
});
