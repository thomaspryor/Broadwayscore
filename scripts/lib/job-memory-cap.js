'use strict';
/**
 * BRO-8167: per-job memory cap for dispatched headless workers.
 *
 * Incident 2026-11-23: one headless claude worker (BRO-8124) grew to 34 GB RSS
 * and stalled the Mac; nothing capped it. Two enforcement points share this
 * pure module:
 *   1. claude-cli.js runClaudeCli samples its own child's process tree every
 *      SAMPLE_INTERVAL_MS (primary; no dependency on the watchdog tab, the
 *      network or a lock).
 *   2. dispatch-watchdog.js sweep runs runLeasePass() over every live job
 *      lease (backstop for a runner that is itself gone/wedged) and prints
 *      the same numbers via `--mem-report` (read-only).
 *
 * Decision logic is pure (evaluatePass); process/ledger I/O is injected so the
 * tests drive the real functions with a fake process table.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const DEFAULT_CAP_GB = 8;
const REQUIRED_STRIKES = 2;          // consecutive over-cap passes before a kill
const SAMPLE_INTERVAL_MS = 30 * 1000;
// BRO-8175: two writers share the strike state (the 60s launchd agent and the
// 90s cmux dashboard sweep). An over-cap pass only ADVANCES a job's strike
// count when its last strike is at least this old, so two passes a second
// apart are one sample, never two.
const MIN_STRIKE_GAP_MS = 30 * 1000;
const FOOTPRINT_TIMEOUT_MS = 5000;
const KILL_GRACE_MS = 10 * 1000;
const GB = 1024 * 1024 * 1024;

/** BSC_JOB_MEMORY_CAP_OFF=1 turns BOTH enforcement points off (rollback switch). */
// BRO-8175: launchd agents do not see a shell's env, so the off switch is also
// a file every enforcer (runner, dashboard sweep, 60s agent) checks.
const OFF_FILE = path.join(require('os').homedir(), '.claude', 'state', 'job-memory-cap-off');
function capDisabled(env = process.env, offFile = OFF_FILE) {
  if (String(env.BSC_JOB_MEMORY_CAP_OFF || '').trim() === '1') return true;
  try { return !!offFile && fs.existsSync(offFile); } catch { return false; }
}

/** BSC_JOB_MEMORY_CAP_GB -> GB. Blank/invalid/<=0 falls back to the default (a typo must not disable the guard). */
function parseCapGB(raw, warn = console.error) {
  const trimmed = String(raw == null ? '' : raw).trim();
  if (trimmed === '') return DEFAULT_CAP_GB;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) {
    warn(`[job-memory-cap] BSC_JOB_MEMORY_CAP_GB="${raw}" is not a positive number — using default ${DEFAULT_CAP_GB}GB`);
    return DEFAULT_CAP_GB;
  }
  return n;
}

/** `ps -axo pid=,ppid=,pgid=,rss=` text -> [{pid, ppid, pgid, rssKB}] */
function parsePsTable(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/);
    if (m) rows.push({ pid: +m[1], ppid: +m[2], pgid: +m[3], rssKB: +m[4] });
  }
  return rows;
}

/** I/O boundary. null when ps fails (fail open: never kill on no data). */
function sampleProcessTable(execFn = execFileSync) {
  try {
    return parsePsTable(execFn('ps', ['-axo', 'pid=,ppid=,pgid=,rss='], { encoding: 'utf8', timeout: 10000, maxBuffer: 32 * 1024 * 1024 }));
  } catch { return null; }
}

/**
 * BRO-8175: `footprint -f bytes --noCategories -p A -p B` text -> Map pid->bytes.
 * Keys ONLY on the per-process header `name [pid]: ... Footprint: N B`
 * (never the trailing `Summary Footprint`), and prefers the block's
 * `phys_footprint: N B` line when present. A pid footprint could not find
 * prints to stderr and simply has no entry (caller falls back to RSS).
 */
function parseFootprintOutput(text) {
  const out = new Map();
  let cur = null;
  for (const line of String(text || '').split('\n')) {
    const h = line.match(/^\S.*\[(\d+)\]:.*\bFootprint:\s*(\d+)\s*B\b/);
    if (h && !/^Summary Footprint/.test(line)) { cur = +h[1]; out.set(cur, +h[2]); continue; }
    if (/^Summary Footprint/.test(line)) { cur = null; continue; }
    const pf = line.match(/^\s*phys_footprint:\s*(\d+)\s*B\b/);
    if (pf && cur !== null) out.set(cur, +pf[1]);
  }
  return out;
}

/** I/O boundary. Map pid->footprint bytes; empty Map on any failure (RSS fallback). */
function sampleFootprints(pids, execFn = execFileSync) {
  const ids = [...new Set(pids)].filter(p => Number.isInteger(p) && p > 1);
  if (!ids.length) return new Map();
  const args = ['-f', 'bytes', '--noCategories'];
  for (const p of ids) args.push('-p', String(p));
  let text = '';
  try {
    text = execFn('/usr/bin/footprint', args, { encoding: 'utf8', timeout: FOOTPRINT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) { text = (e && e.stdout) ? String(e.stdout) : ''; }
  return parseFootprintOutput(text);
}

/**
 * BRO-8175: process table for the given job roots, with footprintBytes on
 * every member of their trees. RSS alone undercounts a runaway whose pages
 * are compressed/swapped (the 2026-11-23 numbers were footprint). null when
 * ps fails (fail open).
 */
function sampleJobRows(rootPids, { psExec = execFileSync, fpExec = execFileSync, alive = pidAlive } = {}) {
  const rows = sampleProcessTable(psExec);
  if (!rows) return null;
  const members = new Set();
  for (const p of rootPids) for (const r of treeOf(p, rows)) members.add(r.pid);
  const fp = sampleFootprints([...members], fpExec);
  return rows.map(r => {
    if (fp.has(r.pid)) return { ...r, footprintBytes: fp.get(r.pid) };
    // A member that exited between ps and footprint (a short-lived git/ps
    // child) holds no memory now; only a still-running one is a real gap.
    return members.has(r.pid) && alive(r.pid) ? { ...r, footprintMissing: true } : r;
  });
}

/** Bytes charged to one process: the larger of RSS and phys_footprint, so the cap never sees less than before. */
function procBytes(r) {
  return Math.max((r.rssKB || 0) * 1024, r.footprintBytes || 0);
}

/**
 * Process tree of rootPid: the pid, every ppid-descendant, and every process
 * in rootPid's process group (catches children reparented to launchd that
 * kept the group). Returns [] when rootPid is not in the table.
 */
function treeOf(rootPid, rows) {
  const root = rows.find(r => r.pid === rootPid);
  if (!root) return [];
  const members = new Map([[root.pid, root]]);
  const kids = new Map();
  for (const r of rows) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r); }
  const stack = [root.pid];
  while (stack.length) {
    for (const c of kids.get(stack.pop()) || []) {
      if (!members.has(c.pid)) { members.set(c.pid, c); stack.push(c.pid); }
    }
  }
  // Process group of the root counts only when the root leads its own group
  // (pgid === pid); otherwise the group is the dispatcher's/shell's and
  // would sweep in unrelated processes.
  if (root.pgid === root.pid && root.pid > 1) {
    for (const r of rows) if (r.pgid === root.pgid && !members.has(r.pid)) members.set(r.pid, r);
  }
  return [...members.values()];
}

function treeRssBytes(rootPid, rows) {
  return treeOf(rootPid, rows).reduce((s, r) => s + procBytes(r), 0);
}

/**
 * One pass over live jobs. Pure.
 * @param {{jobs:{key:string,pid:number,taskId?:string,jobId?:string}[], rows:object[], prevStrikes:Object<string,number>, capGB:number, requiredStrikes?:number, prevStrikeAt?:Object<string,number>, now?:number, minGapMs?:number}} a
 * @returns {{perJob:object[], kills:object[], nextStrikes:Object<string,number>, nextStrikeAt:Object<string,number>}}
 *   Over-cap jobs strike +1; at requiredStrikes consecutive they are in `kills`.
 *   Under-cap or vanished jobs drop their strikes (one pass over never kills).
 *   With prevStrikeAt (BRO-8175), an over-cap pass less than minGapMs after
 *   the job's last strike keeps the count instead of advancing it.
 *   memBytes/memGB = tree sum of max(RSS, phys_footprint) per process.
 */
function evaluatePass({ jobs, rows, prevStrikes = {}, capGB = DEFAULT_CAP_GB, requiredStrikes = REQUIRED_STRIKES, prevStrikeAt = null, now = Date.now(), minGapMs = MIN_STRIKE_GAP_MS }) {
  const capBytes = capGB * GB;
  const perJob = [];
  const kills = [];
  const nextStrikes = {};
  const nextStrikeAt = {};
  for (const j of jobs) {
    const tree = treeOf(j.pid, rows);
    if (!tree.length) continue; // dead / unknown pid: not ours to judge
    if (j.pid === process.pid || j.pid === process.ppid) continue; // never judge the watchdog/dispatcher itself
    const memBytes = tree.reduce((s, r) => s + procBytes(r), 0);
    const over = memBytes > capBytes;
    const prev = prevStrikes[j.key] || 0;
    const lastAt = prevStrikeAt ? prevStrikeAt[j.key] : undefined;
    const tooSoon = prev > 0 && Number.isFinite(lastAt) && now - lastAt < minGapMs;
    // BRO-8175: an under-cap reading built on RSS fallback (footprint failed
    // for a tree member) is not proof the job recovered — RSS misses
    // compressed pages. Hold the strike instead of clearing it.
    const degraded = tree.some(r => r.footprintMissing);
    const hold = !over && degraded && prev > 0;
    const strikes = over ? (tooSoon ? prev : prev + 1) : (hold ? prev : 0);
    if (over) { nextStrikes[j.key] = strikes; nextStrikeAt[j.key] = tooSoon ? lastAt : now; }
    if (hold) { nextStrikes[j.key] = prev; if (Number.isFinite(lastAt)) nextStrikeAt[j.key] = lastAt; }
    const entry = { ...j, memBytes, memGB: memBytes / GB, over, degraded, strikes, pids: tree.map(r => r.pid), procs: tree.map(r => ({ pid: r.pid, bytes: procBytes(r) })) };
    perJob.push(entry);
    if (strikes >= requiredStrikes) kills.push(entry);
  }
  return { perJob, kills, nextStrikes, nextStrikeAt };
}

/** SIGTERM the whole tree, SIGKILL survivors after graceMs. Deps injected for tests. */
async function killTree(pids, { kill = process.kill.bind(process), sleep = (ms) => new Promise(r => setTimeout(r, ms)), graceMs = KILL_GRACE_MS, alive = (p) => { try { kill(p, 0); return true; } catch { return false; } } } = {}) {
  const send = (sig) => { for (const p of pids) { try { kill(p, sig); } catch { /* gone */ } } };
  send('SIGTERM');
  await sleep(graceMs);
  const survivors = pids.filter(alive);
  for (const p of survivors) { try { kill(p, 'SIGKILL'); } catch { /* gone */ } }
  return { signalled: pids.length, sigkilled: survivors.length };
}

const LABEL_RE = /^[A-Za-z0-9._-]{1,40}$/;
const INTERPRETERS = new Set(['node', 'npx', 'bash', 'sh', 'zsh', 'python3', 'python', 'tsx']);
/**
 * PURE. A name for one `ps args` line that is safe to post: program, plus the script's file name for an
 * interpreter. Never raw arguments (they can hold keys): inline code (-c/-e/-p) is not read at all, and
 * a word is used only when it is a plain file name. Test files share one label, so 20 parallel test
 * processes read as one line instead of 20.
 */
function processLabel(args) {
  const words = String(args || '').trim().split(/\s+/);
  const base = (w) => { const b = String(w || '').split('/').pop().replace(/^-/, ''); return LABEL_RE.test(b) ? b : null; };
  const program = base(words[0]);
  if (!program) return 'other';
  if (!INTERPRETERS.has(program)) return program;
  for (const w of words.slice(1)) {
    if (/^(?:-[A-Za-z]*[cep]|--(?:eval|print)(?:=.*)?)$/.test(w)) return `${program} inline`;
    if (w === '--test') return `${program} --test`;
    if (w.startsWith('-')) continue;
    const b = base(w);
    // Only a script file or an installed tool: any other word may be the value of the flag before it.
    if (!b || !(/\.(?:js|mjs|cjs|ts|sh|py)$/.test(b) || w.includes('node_modules/.bin/'))) return program;
    return /\.test\.(?:js|mjs|cjs|ts)$/.test(b) ? `${program} test files` : `${program} ${b}`;
  }
  return program;
}

/**
 * BRO-10063: what the killed tree was made of, biggest group first: "37 procs, most: node test files x20 9.1GB, ...".
 * Call before the kill. When ps fails, only the count is given. Sums max(RSS, footprint) like the cap
 * itself, so pages shared between children count once per child.
 */
function describeTree(entry, execFn = execFileSync) {
  const procs = entry.procs || [];
  if (!procs.length) return '';
  const count = `${procs.length} procs`;
  let text;
  try {
    text = execFn('ps', ['-ww', '-o', 'pid=,args=', '-p', procs.map(p => p.pid).join(',')], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) { text = e && e.stdout ? String(e.stdout) : ''; } // ps exits 1 when one pid is already gone
  const labels = new Map();
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(.+)$/);
    if (m) labels.set(+m[1], processLabel(m[2]));
  }
  if (!labels.size) return count;
  const groups = new Map();
  for (const p of procs) {
    const label = labels.get(p.pid) || 'exited';
    const g = groups.get(label) || { n: 0, bytes: 0 };
    g.n++; g.bytes += p.bytes; groups.set(label, g);
  }
  const top = [...groups].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 3)
    .map(([label, g]) => `${label}${g.n > 1 ? ` x${g.n}` : ''} ${(g.bytes / GB).toFixed(1)}GB`);
  return `${count}, most: ${top.join(', ')}`;
}

function memoryCapReason(entry, capGB, tree = '') {
  return `memory-cap ${capGB}GB (tree memory ${entry.memGB.toFixed(1)}GB over ${entry.strikes} consecutive passes${tree ? `; ${tree}` : ''})`;
}

// ── watchdog backstop ───────────────────────────────────────────────────────

/**
 * Live job leases that recorded a pid: [{key, pid, taskId, jobId}].
 * Liveness is bsc-runner's own leaseLooksLive (pid is a claude process AND
 * started near the lease), so a stale lease whose pid was recycled by an
 * unrelated process is never signalled.
 */
function liveJobsFromLeases(leaseRoot, { looksLive = (lease) => require('./bsc-runner.js').leaseLooksLive(lease) } = {}) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(leaseRoot); } catch { return out; }
  for (const d of dirs) {
    try {
      const lease = JSON.parse(fs.readFileSync(path.join(leaseRoot, d, 'lease.json'), 'utf8'));
      if (lease && Number.isInteger(lease.pid) && lease.pid > 1 && looksLive(lease)) {
        out.push({ key: lease.jobId || d, pid: lease.pid, taskId: d, jobId: lease.jobId || null });
      }
    } catch { /* unreadable lease: skip */ }
  }
  return out;
}

// Strikes older than this are not "consecutive" (e.g. after a watchdog outage).
const STRIKE_MAX_AGE_MS = 10 * 60 * 1000;
/**
 * State file: { ts, strikes: {key:n}, strikeAt: {key: epochMs} }. ts is the
 * last pass (liveness for --health). A strike older than STRIKE_MAX_AGE_MS is
 * dropped. Pre-BRO-8175 files (no strikeAt) use ts for every key.
 */
function readState(statePath, now = Date.now()) {
  try {
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const tsMs = Date.parse(st.ts);
    const strikes = {};
    const strikeAt = {};
    for (const [k, n] of Object.entries(st.strikes || {})) {
      const at = st.strikeAt && Number.isFinite(st.strikeAt[k]) ? st.strikeAt[k] : tsMs;
      if (Number.isFinite(at) && now - at <= STRIKE_MAX_AGE_MS) { strikes[k] = n; strikeAt[k] = at; }
    }
    return { strikes, strikeAt };
  } catch { return { strikes: {}, strikeAt: {} }; }
}
function readStrikes(statePath, now = Date.now()) { return readState(statePath, now).strikes; }
function writeStrikes(statePath, strikes, strikeAt = {}, now = Date.now()) {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmp = `${statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ts: new Date(now).toISOString(), strikes, strikeAt }, null, 2));
    fs.renameSync(tmp, statePath);
  } catch { /* best effort; worst case the next pass re-strikes */ }
}

/** Age of the last pass recorded in the state file, or null when missing/unreadable. */
function stateAgeMs(statePath, now = Date.now()) {
  try {
    const t = Date.parse(JSON.parse(fs.readFileSync(statePath, 'utf8')).ts);
    return Number.isFinite(t) ? now - t : null;
  } catch { return null; }
}

function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); } }
/**
 * BRO-8175: one pass at a time across the launchd agent and the dashboard
 * sweep. mkdir lock + pid file (same shape as dispatch-watchdog acquireLock):
 * a holder that died (SIGKILL/jetsam under memory pressure) is reclaimed, a
 * pid-less dir is only broken once it is older than 60s.
 */
const LOCK_STALE_MS = 2 * 60 * 1000; // a pass is ~kills x 10s grace + ps/footprint; 2 min is never legitimate
function acquirePassLock(lockDir, { alive = pidAlive, now = Date.now() } = {}) {
  const pidFile = path.join(lockDir, 'pid');
  const mine = String(process.pid);
  const ownsIt = () => { try { return fs.readFileSync(pidFile, 'utf8').trim() === mine; } catch { return false; } };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(path.dirname(lockDir), { recursive: true });
      fs.mkdirSync(lockDir);
      fs.writeFileSync(pidFile, mine);
      // Same ownership re-read as dispatch-watchdog acquireLock: a reclaimer
      // that replaced the dir between our mkdir and now wins; we back off.
      if (!ownsIt()) return null;
      return () => { if (ownsIt()) { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* gone */ } } };
    } catch {
      let ageMs = 0;
      try { ageMs = now - fs.statSync(lockDir).mtimeMs; } catch { continue; }
      let holder = null;
      try { holder = parseInt(fs.readFileSync(pidFile, 'utf8'), 10); } catch { holder = null; }
      // A live holder blocks only while the lock is young: after SIGKILL/jetsam
      // the pid can be reused by any process (EPERM reads as alive).
      if (ageMs < LOCK_STALE_MS) {
        if (holder && holder !== process.pid && alive(holder)) return null;
        if (!holder && ageMs < 60 * 1000) return null;
      }
      try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* raced */ }
    }
  }
  return null;
}

/**
 * One watchdog pass. dryRun / report-only prints and kills nothing and does
 * not touch state. Returns { perJob, killed }.
 */
async function runLeasePass({ jobs, rows, statePath, capGB, dryRun = false, ledger, killFn = killTree, describeFn = describeTree, alert = null, log = console.log, now = Date.now() }) {
  if (capDisabled()) return { perJob: [], killed: [], skipped: 'disabled' };
  if (!rows) return { perJob: [], killed: [], skipped: 'ps-unavailable' };
  if (dryRun) {
    const { perJob } = evaluatePass({ jobs, rows, prevStrikes: {}, capGB, now });
    logPerJob(perJob, capGB, log);
    return { perJob, killed: [] };
  }
  const release = acquirePassLock(`${statePath}.lock`, { now });
  if (!release) { log('[memory-cap] another pass holds the lock — skipping'); return { perJob: [], killed: [], skipped: 'locked' }; }
  try {
    const prev = readState(statePath, now);
    const { perJob, kills, nextStrikes, nextStrikeAt } = evaluatePass({ jobs, rows, prevStrikes: prev.strikes, prevStrikeAt: prev.strikeAt, capGB, now });
    logPerJob(perJob, capGB, log);
    const killed = [];
    // Named before any kill: killFn waits out a grace period, and the next tree may have moved on by then.
    const reasons = kills.map(k => memoryCapReason(k, capGB, describeFn(k)));
    for (const [i, k] of kills.entries()) {
      const reason = reasons[i];
      // Row BEFORE the kill (BRO-8175): the runner, if alive, sees its child
      // close within the SIGTERM grace and checks for an existing terminal
      // row; written after killTree's 10s grace it found none and appended a
      // second FAILED row (two dead attempts for one job).
      // stage stays the shared 'error' spelling (claude-cli.js STAGES contract);
      // the cap rides as fields so retry/breaker classification is unchanged.
      // rssGB keeps its BRO-8167 name for ledger readers; it now carries the
      // tree's max(RSS, footprint) total.
      try {
        ledger.appendEntry({ event: ledger.JOB_EVENTS.FAILED, taskId: k.taskId, jobId: k.jobId, stage: 'implementer-error', reason, memoryCapGB: capGB, rssGB: Number(k.memGB.toFixed(2)), detail: reason, killedBy: 'watchdog-memory-cap' });
      } catch (e) { log(`[memory-cap] ledger write failed: ${e.message}`); }
      await killFn(k.pids);
      if (alert) { try { alert({ taskId: k.taskId, jobId: k.jobId, reason }); } catch { /* alert is best effort */ } }
      delete nextStrikes[k.key];
      delete nextStrikeAt[k.key];
      killed.push(k);
    }
    writeStrikes(statePath, nextStrikes, nextStrikeAt, now);
    return { perJob, killed };
  } finally { release(); }
}

function logPerJob(perJob, capGB, log) {
  for (const j of perJob) log(`[memory-cap] ${j.taskId} job=${j.jobId || '?'} pid=${j.pid} tree=${j.pids.length} proc mem=${j.memGB.toFixed(2)}GB${j.degraded ? ' (footprint unavailable, RSS only)' : ''} cap=${capGB}GB${j.over ? ` OVER (strike ${j.strikes})` : ''}`);
}

module.exports = {
  DEFAULT_CAP_GB, REQUIRED_STRIKES, SAMPLE_INTERVAL_MS, KILL_GRACE_MS, MIN_STRIKE_GAP_MS, STRIKE_MAX_AGE_MS,
  OFF_FILE, LOCK_STALE_MS, capDisabled, parseCapGB, parsePsTable, sampleProcessTable, treeOf, treeRssBytes, evaluatePass,
  parseFootprintOutput, sampleFootprints, sampleJobRows, procBytes,
  killTree, memoryCapReason, processLabel, describeTree, liveJobsFromLeases, runLeasePass,
  readState, readStrikes, writeStrikes, stateAgeMs, acquirePassLock,
};
