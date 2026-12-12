'use strict';
// BRO-4297 / BRO-8827: the dispatch free-disk floor, as a dependency-free leaf.
// Lives outside bsc-runner.js so lightweight modules (cc-zipnum-index.js) can
// read it without pulling bsc-runner's ~18K-file require graph into the Vercel
// detect-route trace (that graph timed out trace-excludes-data-dirs-live-data
// at 300s and refused three Land runs). Keep this file free of requires.
const DEFAULT_DISPATCH_DISK_FLOOR_GB = 15;

/**
 * BSC_DISPATCH_DISK_FLOOR_GB -> GB. A blank/whitespace value is "unset"
 * (Number('') is 0, which silently turned the floor off); a non-numeric or
 * negative value falls back to the default with one warning.
 */
function parseDispatchFloorGB(raw, warn = console.error) {
  const trimmed = String(raw == null ? '' : raw).trim();
  if (trimmed === '') return DEFAULT_DISPATCH_DISK_FLOOR_GB;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) {
    warn(`[bsc-runner] BSC_DISPATCH_DISK_FLOOR_GB="${raw}" is not a valid non-negative number — using default ${DEFAULT_DISPATCH_DISK_FLOOR_GB}GB`);
    return DEFAULT_DISPATCH_DISK_FLOOR_GB;
  }
  return n;
}

module.exports = { DEFAULT_DISPATCH_DISK_FLOOR_GB, parseDispatchFloorGB };
