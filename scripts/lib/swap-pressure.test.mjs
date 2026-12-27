/**
 * BRO-2205 root-cause follow-up: swap headroom is the signal nothing in the
 * pipeline currently reads. These tests exercise the pure parser/decision
 * functions against a real captured `sysctl vm.swapusage` line (macOS,
 * encrypted swap) plus edge cases, per CLAUDE.md rule 15.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSwapUsage, isSwapPressureCritical, parseTopProcess, swapDiskNote, swapHog } from '../../scripts/lib/swap-pressure.js';

test('parseSwapUsage: parses a real macOS vm.swapusage line (encrypted swap)', () => {
  const result = parseSwapUsage('vm.swapusage: total = 14336.00M  used = 13365.19M  free = 970.81M  (encrypted)');
  assert.deepEqual(result, { totalMB: 14336, usedMB: 13365.19, freeMB: 970.81 });
});

test('parseSwapUsage: parses a line without the trailing "(encrypted)" tag', () => {
  const result = parseSwapUsage('vm.swapusage: total = 2048.00M  used = 0.00M  free = 2048.00M');
  assert.deepEqual(result, { totalMB: 2048, usedMB: 0, freeMB: 2048 });
});

test('parseSwapUsage: unparseable input (missing binary, unexpected format) returns null, not a throw', () => {
  assert.equal(parseSwapUsage(''), null);
  assert.equal(parseSwapUsage('sysctl: unknown oid'), null);
  assert.equal(parseSwapUsage(undefined), null);
});

test('parseSwapUsage: a malformed multi-dot number (garbled/truncated line) returns null, not NaN', () => {
  // Adversarial review finding: [\d.]+ matches "1.2.3" and Number("1.2.3")
  // is NaN, which must not silently read as healthy (NaN < floor is always
  // false in isSwapPressureCritical).
  const result = parseSwapUsage('vm.swapusage: total = 14336.00M  used = 13365.19M  free = 1.2.3M');
  assert.equal(result, null);
});

test('isSwapPressureCritical: below the floor is critical', () => {
  assert.equal(isSwapPressureCritical({ totalMB: 14336, freeMB: 970.81, floorMB: 1024 }), true);
});

test('isSwapPressureCritical: at or above the floor is not critical', () => {
  assert.equal(isSwapPressureCritical({ totalMB: 14336, freeMB: 2048, floorMB: 1024 }), false);
  assert.equal(isSwapPressureCritical({ totalMB: 14336, freeMB: 1024, floorMB: 1024 }), false);
});

test('isSwapPressureCritical: totalMB=0 (no swap allocated yet) is never critical, even with freeMB below the floor', () => {
  // Final-pass review finding: a freshly-booted Mac with no swap pressure
  // reads {totalMB: 0, freeMB: 0}, which would trip "critical" against any
  // positive floor despite there being no actual pressure. totalMB===0
  // means "no pressure data yet", not "critical".
  assert.equal(isSwapPressureCritical({ totalMB: 0, freeMB: 0, floorMB: 1024 }), false);
});

// BRO-9661: real `top -l 1 -o mem -stats pid,uid,mem,command` output, 2026-12-27.
const TOP = `Processes: 903 total, 4 running
PhysMem: 35G used (4120M wired, 14G compressor), 280M unused.

PID   UID MEM   COMMAND
562   0   38G   fseventsd
631   88  1882M+ WindowServer
8454  501 495M  Brave Browser He
`;

test('parseTopProcess: reads the biggest process, spaces and growth marks included', () => {
  assert.deepEqual(parseTopProcess(TOP), { pid: 562, uid: 0, gib: 38, name: 'fseventsd' });
  const noLeak = TOP.replace(/^562.*\n/m, '');
  assert.deepEqual(parseTopProcess(noLeak), { pid: 631, uid: 88, gib: 1882 / 1024, name: 'WindowServer' });
  assert.equal(parseTopProcess(noLeak.replace(/^631.*\n/m, '')).name, 'Brave Browser He');
  for (const bad of ['', undefined, 'top: error', '562 0 38G fseventsd']) assert.equal(parseTopProcess(bad), null);
});

test('swapDiskNote: silent under the limit; else measurements and who can clear it', () => {
  const swap = { totalMB: 21504 };
  const top = parseTopProcess(TOP);
  assert.match(swapDiskNote({ swap: null, top }), /could not be read/, 'unreadable is not the same as fine');
  assert.equal(swapDiskNote({ swap: { totalMB: 8191 }, top }), '');
  assert.match(swapDiskNote({ swap: { totalMB: 8192 }, top }), /hold 8\.0 GiB/);
  assert.match(swapDiskNote({ swap, top }), /if it is the cause, the owner has to restart/);
  assert.doesNotMatch(swapDiskNote({ swap, top: { ...top, uid: 501 } }), /owner has to restart/);
  assert.match(swapDiskNote({ swap, top: { ...top, gib: 2 } }), /No single process/);
  assert.match(swapDiskNote({ swap, top: null }), /top -l 1/);
});

test('BRO-9646: a system process is never one to quit, and swapHog needs large swap plus one outsized process', () => {
  const swap = { totalMB: 19456 };
  const top = parseTopProcess(TOP);
  const windowServer = { ...top, uid: 88, name: 'WindowServer' };
  assert.match(swapDiskNote({ swap, top: windowServer }), /never stop it/);
  assert.equal(swapHog({ swap, top: windowServer }).system, true);
  assert.equal(swapHog({ swap, top: { ...top, uid: 501 } }).system, false);
  assert.deepEqual(swapHog({ swap, top }), { swapGb: 19, memGb: 38, command: 'fseventsd', system: true });
  assert.equal(swapHog({ swap: { totalMB: 3072 }, top }), null, 'little swap');
  assert.equal(swapHog({ swap, top: { ...top, gib: 1.8 } }), null, 'no single hog');
  assert.equal(swapHog({ swap: null, top }), null);
  assert.equal(swapHog({ swap, top: null }), null);
});
