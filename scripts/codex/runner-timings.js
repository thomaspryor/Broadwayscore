'use strict';

// BRO-9925. Synchronous phases only. An "end" means the call returned,
// including a red verdict. Wait ends on entry to both locks. Held measures
// work inside the callback, excluding release. Gates and builds are nested
// within held. A skipped batch has no timing, including a missing base file.
const phases = new Set([
  'exec', 'review', 'land-wait', 'land-held', 'build-wait', 'build-held',
  'branch', 'isolated', 'base', 'prepare-base', 'build-branch', 'build-base',
  'lock-commit', 'lock-push',
]);
const gates = new Set(['unit-tests-node', 'scripts-lib-tests', 'lint-workflows']);
const count = v => Number.isSafeInteger(v) && v >= 0;
const noop = () => {};

function createRunnerTimings({ slot, card, write, now = () => performance.now() }) {
  // Errors in these diagnostics can never decide a gate or mask a timeout.
  // Do not accept a reason, file path, message, exception or command output.
  function begin(phase, gate, files) {
    try {
      if (!phases.has(phase) || !count(slot) || (gate != null && !gates.has(gate))
          || (files != null && !count(files))) return noop;
      const id = card();
      const key = typeof id === 'string' && /^BRO-[1-9]\d{0,9}$/.test(id) ? id : '-';
      const prefix = `runner-time slot=${slot} card=${key} phase=${phase}`
        + (gate ? ` gate=${gate}` : '') + (files != null ? ` files=${files}` : '');
      const start = now();
      if (!Number.isFinite(start)) return noop;
      write(`${prefix} start`);
      return returned => {
        try {
          const end = now();
          const ms = Number.isFinite(end) && end >= start ? Math.round(end - start) : null;
          if (count(ms)) write(`${prefix} ${returned ? 'end' : 'threw'} ms=${ms}`);
        } catch { /* diagnostic only */ }
      };
    } catch { return noop; }
  }

  function time(phase, fn, gate, files) {
    const done = begin(phase, gate, files);
    let returned = false;
    try {
      const value = fn();
      returned = true;
      return value;
    } finally { done(returned); }
  }

  function locked(kind, acquire, fn) {
    if (kind !== 'land' && kind !== 'build') return acquire(fn);
    const waited = begin(kind + '-wait');
    let entered = false;
    try {
      return acquire(() => {
        entered = true;
        waited(true);
        return time(kind + '-held', fn);
      });
    } finally {
      if (!entered) waited(false);
    }
  }

  return { time, locked };
}

module.exports = { createRunnerTimings };
