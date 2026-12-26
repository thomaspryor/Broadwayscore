'use strict';

// BRO-3215: `node --test` defaults to availableParallelism() - 1 concurrent files.
// On a many-core Mac that is ~23 child processes at once over ~280 files, and about
// 50 unrelated tests failed in the full run while every one of them passed alone
// (timeouts and descriptor pressure under load, not shared state: each file runs in
// its own process). The local runner caps concurrency; CI's own step is unchanged.
// UNIT_TEST_CONCURRENCY=N overrides (1 to 64).

const DEFAULT_CAP = 8;

function unitTestConcurrency({ env = process.env, cpus = 1 } = {}) {
  const raw = env.UNIT_TEST_CONCURRENCY;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= 64) return n;
  }
  const cores = Number.isFinite(cpus) ? Math.floor(cpus) : 1;
  return Math.max(1, Math.min(DEFAULT_CAP, cores - 1));
}

module.exports = { unitTestConcurrency, DEFAULT_CAP };
