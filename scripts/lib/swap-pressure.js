'use strict';
/**
 * Swap-pressure measurement (BRO-2205 root-cause follow-up).
 *
 * The 2026-08-16 cyrus-edge ENOSPC crash was investigated and corrected
 * twice: first blamed on whole-disk exhaustion (wrong — the owner's own
 * `df` showed 35GB+ free), then narrowed to "something returned ENOSPC,
 * cause unconfirmed." Re-investigated 2026-09-16: `diskutil info` confirms
 * the Data volume's reported free space IS the real APFS container free
 * space (not a distinct, hidden quota) — so the existing df-based floor
 * checks (disk-floor-check.sh, gc-merged-worktrees.sh, bsc-runner.js
 * freeDiskGB) are measuring the right thing. What none of them account for:
 * that number is volatile on a seconds-to-minutes timescale, because macOS
 * dynamically grows the VM (swap) volume under memory pressure, and swap
 * growth draws from the exact same shared container pool an ordinary write
 * draws from. A brief swap-growth burst (many concurrent worktree
 * sessions running node/tsc/next at once is exactly this Mac's normal
 * load) can transiently exhaust the container even though a `df` check a
 * few seconds before or after shows a healthy margin — a classic
 * check-then-act race the existing floor checks cannot see, because
 * nothing in the pipeline reads swap/memory pressure at all. Confirmed
 * live and reproducible on 2026-09-16: swap was at 13.3/14.3GB (970MB of
 * its own headroom) with only ~116MB of free RAM pages system-wide, while
 * container free space sat at ~19-20GB — comfortably above every existing
 * floor (5GB dispatch, 20GB GC) despite the machine visibly straining.
 *
 * This module is the missing signal: swap headroom, parsed from
 * `sysctl vm.swapusage`. It is deliberately NOT wired into bsc-runner.js's
 * dispatch-refusal path in this change — that is critical/shared dispatch
 * infrastructure (CLAUDE.md rule 18) and flipping a new hard gate live,
 * on a machine that reads as already under pressure by this exact metric,
 * is a fleet-wide behavior change that needs its own review, not a rider
 * on a root-cause investigation. What this DOES give the pipeline today:
 * a standalone, testable signal that a future CLI wrapper or alert path can
 * call once an owner has picked a threshold — no such wrapper exists yet
 * (final-pass review finding: an earlier draft of this comment pointed at
 * scripts/check-swap-pressure.js as if it were already built).
 */
const { execFileSync } = require('child_process');
const { SYSCTL } = require('./system-bin');

/**
 * Parse `sysctl vm.swapusage` output, e.g.:
 *   "vm.swapusage: total = 14336.00M  used = 13365.19M  free = 970.81M  (encrypted)"
 *
 * @param {string} output
 * @returns {{totalMB: number, usedMB: number, freeMB: number}|null} null if
 *   the line is missing or doesn't parse (e.g. non-macOS, sysctl renamed).
 */
function parseSwapUsage(output) {
  const match = /total\s*=\s*([\d.]+)M\s+used\s*=\s*([\d.]+)M\s+free\s*=\s*([\d.]+)M/.exec(output || '');
  if (!match) return null;
  const [, totalMB, usedMB, freeMB] = match;
  const parsed = { totalMB: Number(totalMB), usedMB: Number(usedMB), freeMB: Number(freeMB) };
  // The capture group `[\d.]+` accepts malformed multi-dot numbers (e.g. a
  // truncated/garbled sysctl line reading "1.2.3M"), which Number() turns
  // into NaN rather than throwing (adversarial review finding). A NaN freeMB
  // silently reads as "not critical" in isSwapPressureCritical (NaN < floor
  // is always false) — fail to null like any other unparseable line instead
  // of returning a value that looks healthy.
  if (!Object.values(parsed).every(Number.isFinite)) return null;
  return parsed;
}

/**
 * IO wrapper around `sysctl vm.swapusage`. Fails to null (never throws) —
 * same fail-open contract as bsc-runner.js's freeDiskGB: a missing/broken
 * sysctl (non-macOS, sandboxed CI) must never be mistaken for zero headroom.
 *
 * @returns {{totalMB: number, usedMB: number, freeMB: number}|null}
 */
function currentSwapUsage() {
  try {
    const out = execFileSync(SYSCTL, ['vm.swapusage'], { encoding: 'utf8', timeout: 10000 });
    return parseSwapUsage(out);
  } catch {
    return null;
  }
}

/**
 * CAVEAT (adversarial review, BRO-2205): macOS grows the swap volume
 * dynamically — `totalMB` is not a fixed ceiling, it is however much swap
 * happens to be allocated right now. That means (a) a freshly-booted Mac
 * with no swap pressure yet can read `{totalMB: 0, usedMB: 0, freeMB: 0}`,
 * which would trip "critical" against any positive floor despite there
 * being no actual pressure; and (b) macOS can relieve a "critical" reading
 * by simply allocating another swapfile, which frees up `freeMB` again
 * without the underlying memory pressure having eased at all. This
 * function is a literal headroom-vs-floor comparison — it is not, by
 * itself, a memory-pressure verdict.
 *
 * `totalMB` is a required parameter specifically to enforce caveat (a) in
 * code rather than leave it as a doc comment a caller has to remember
 * (final-pass review finding: an earlier version documented this caveat
 * but the function signature didn't even accept totalMB, so nothing
 * actually enforced it — the first real caller would have gotten a false
 * "critical" alert on a quiet machine with no swap allocated yet).
 *
 * @param {object} d
 * @param {number} d.totalMB - current swap ceiling; 0 means no swap
 *   allocated yet, i.e. no pressure data, not evidence of pressure
 * @param {number} d.freeMB - current swap headroom (within swap's own ceiling)
 * @param {number} d.floorMB - alert threshold
 * @returns {boolean} true iff swap headroom is below the floor AND swap is
 *   actually allocated
 */
function isSwapPressureCritical({ totalMB, freeMB, floorMB }) {
  if (totalMB === 0) return false;
  return freeMB < floorMB;
}

/**
 * BRO-3034 #5: the memory-pressure VERDICT, which neither swap number above
 * is. Crown sessions watched "swap used >= 85%"; the harness then killed a
 * background task for low memory with swap at 582M of 2,048M (28%). Neither
 * swap figure can say that: `used` is a high-water mark macOS never shrinks,
 * and `total` grows on demand (caveat above). Raw free pages cannot either:
 * they sit near vm_page_free_target whatever is available (BRO-3053,
 * claude-cli.js), so the card's "138MB free, 7.4GB inactive" was the normal
 * steady state, not the incident.
 *
 * The kernel's own verdict is `sysctl -n kern.memorystatus_vm_pressure_level`:
 * 1 normal, 2 warning, 4 critical (the same level `memory_pressure` and the
 * jetsam killer act on). Read that, never swap percent, to decide whether a
 * dispatch is viable.
 */
const VM_PRESSURE_LEVELS = Object.freeze({ 1: 'normal', 2: 'warning', 4: 'critical' });

/**
 * @param {string|number} raw output of `sysctl -n kern.memorystatus_vm_pressure_level`
 * @returns {{level:'normal'|'warning'|'critical', critical:boolean, dispatchViable:boolean}|null}
 *   null when the value is missing or unknown (non-macOS): no verdict, never "normal".
 */
function classifyVmPressureLevel(raw) {
  const level = VM_PRESSURE_LEVELS[Number(String(raw == null ? '' : raw).trim())];
  if (!level) return null;
  return { level, critical: level === 'critical', dispatchViable: level === 'normal' };
}

/** I/O wrapper. null off macOS or when sysctl fails. */
function currentVmPressure() {
  try {
    return classifyVmPressureLevel(execFileSync(SYSCTL, ['-n', 'kern.memorystatus_vm_pressure_level'], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    }));
  } catch {
    return null;
  }
}

/**
 * BRO-9661: swap files live on the same disk as everything else, and only the
 * process holding the memory (or a restart) gives them back. On 2026-12-27
 * fseventsd had leaked to 38 GiB, swap held 21 GiB of disk, and every cleanup
 * script freed nothing because none of them looks here.
 */
const SWAP_HOG_GIB = 8; // normal load on this Mac leaves a few GiB; a leak passes this
const PROC_HOG_GIB = 10; // digest line only: over a quarter of this Mac's 36 GB is a leak, not a workload
/** macOS gives people uids from 501. Lower uids are system processes: never stop them automatically. */
const isSystemUid = (uid) => uid < 500;
const FSEVENTSD_RECOVERY = "Tom can clear fseventsd with his Mac password:\nsudo killall fseventsd\nmacOS starts the process again. Do not restart the Mac remotely: FileVault leaves it at a password screen.";

/** Parse `top -l 1 -o mem -stats pid,uid,mem,command`: the biggest process, or null. */
function parseTopProcess(output, name = null) {
  const lines = String(output || '').split('\n');
  const head = lines.findIndex((l) => /^PID\s+UID\s+MEM\s+COMMAND/.test(l));
  if (head < 0) return null;
  let best = null;
  for (const l of lines.slice(head + 1)) {
    const m = /^\s*(\d+)\*?\s+(\d+)\s+([\d.]+)([BKMGT])[+-]?\s+(.+?)\s*$/.exec(l);
    if (!m || (name && m[5] !== name)) continue;
    const gib = Number(m[3]) * { B: 1 / 1024 ** 3, K: 1 / 1024 ** 2, M: 1 / 1024, G: 1, T: 1024 }[m[4]];
    if (Number.isFinite(gib) && (!best || gib > best.gib)) best = { pid: Number(m[1]), uid: Number(m[2]), gib, name: m[5] };
  }
  return best;
}

/** I/O wrapper. `top` counts swapped-out memory, which ps rss does not. */
function currentTopProcess() {
  try {
    return parseTopProcess(execFileSync('/usr/bin/top', ['-l', '1', '-o', 'mem', '-n', '5', '-stats', 'pid,uid,mem,command'],
      { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { return null; }
}

/** Pure: one paragraph for a disk card when swap takes a large share of the disk,
 *  else ''. Measurements and what to check, not a verdict: neither number proves
 *  that the biggest process owns the swap, or that swap is the whole shortfall. */
function swapDiskNote({ swap, top }) {
  if (!swap) return 'Swap size could not be read. Check it by hand: `sysctl vm.swapusage` (swap files use this same disk).';
  if (!(swap.totalMB / 1024 >= SWAP_HOG_GIB)) return '';
  const size = `Swap files hold ${(swap.totalMB / 1024).toFixed(1)} GiB of this disk. The cleanup scripts cannot free that part; it can come back when the process holding the memory exits.`;
  if (!top) return `${size} Find the biggest process: \`top -l 1 -o mem -n 5\`.`;
  const who = `The largest process now is ${top.name} (pid ${top.pid}, uid ${top.uid}) at ${top.gib.toFixed(1)} GiB.`;
  if (top.gib < SWAP_HOG_GIB) return `${size} ${who} No single process explains it: look for many jobs running at once.`;
  if (top.name === 'fseventsd' && top.uid === 0) return `${size} ${who} ${FSEVENTSD_RECOVERY}`;
  return `${size} ${who} Find out what it is and why it grew. ${isSystemUid(top.uid)
    ? 'It is a system process, so never stop it automatically. Investigate with the owner; do not restart the Mac remotely because FileVault leaves it at a password screen.'
    : 'If it is the cause, ending it frees the space; never end the owner\'s own apps without asking.'}`;
}

/** Pure (BRO-9646): {swapGb, memGb, command, system} for the digest line when one process explains large swap, else null. */
function swapHog({ swap, top }) {
  if (!swap || !top || !(swap.totalMB / 1024 >= SWAP_HOG_GIB) || top.gib < PROC_HOG_GIB) return null;
  return { swapGb: Math.round(swap.totalMB / 1024), memGb: Math.round(top.gib), command: top.name, system: isSystemUid(top.uid) };
}

/** I/O wrapper. null off macOS, on any failure, or when swap is not the cause (then `top` is not run). */
function currentSwapHog() {
  const swap = currentSwapUsage();
  if (!swap || !(swap.totalMB / 1024 >= SWAP_HOG_GIB)) return null;
  return swapHog({ swap, top: currentTopProcess() });
}

module.exports = {
  FSEVENTSD_RECOVERY, SWAP_HOG_GIB, parseTopProcess, currentTopProcess, swapDiskNote, swapHog, currentSwapHog,
  parseSwapUsage, currentSwapUsage, isSwapPressureCritical,
  VM_PRESSURE_LEVELS, classifyVmPressureLevel, currentVmPressure,
};
