'use strict';
// BRO-10180: sampled by the existing hourly low-disk check, even on a healthy disk.
const { execFileSync } = require('child_process');
const { parseTopProcess } = require('./swap-pressure.js');
const WARN_GIB = 10;
const RECOVERED_GIB = 1; // hysteresis: hovering around 10 GiB is still one episode

function sampleMacMemory({ platform = process.platform, exec = execFileSync,
  jobs = () => require('./mac-job-limit.js').occupiedJobs() } = {}) {
  if (platform !== 'darwin') return null;
  let output = '';
  try {
    // No top-five limit: a small fseventsd baseline must remain visible. top's
    // MEM includes swapped/compressed memory; ps RSS would hide the leak.
    output = exec('/usr/bin/top', ['-l', '1', '-o', 'mem', '-stats', 'pid,uid,mem,command'],
      { encoding: 'utf8', timeout: 20000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { /* log an unknown sample, never clear an episode */ }
  const fseventsd = parseTopProcess(output, 'fseventsd');
  let runningJobs = null;
  let jobIds = null;
  try { const live = jobs(); runningJobs = live.length; jobIds = live.map((j) => j.taskId); } catch { /* unknown */ }
  // Counts only, no command arguments or user paths. These are correlation
  // signals, not proof of which client caused a leak. GC's adjacent log lines
  // record worktree removals; short jobs between hourly samples can be missed.
  const names = String(output).split('\n').map((l) => /^\s*\d+\*?\s+\d+\s+[\d.]+[BKMGT][+-]?\s+(.+?)\s*$/.exec(l)?.[1]).filter(Boolean);
  const count = (re) => names.length ? names.filter((n) => re.test(n)).length : null;
  return { fseventsd, runningJobs, jobIds, activity: {
    builds: count(/^(xcodebuild|Xcode)$/), simulators: count(/^(Simulator|simctl|CoreSimulator)/),
    codex: count(/^codex$/i), claude: count(/^claude$/i), git: count(/^git$/),
  } };
}

function memoryLog(sample, free, nowMs) {
  return `MAC-MEMORY ${JSON.stringify({ at: new Date(nowMs).toISOString(), freeGiB: Number.isFinite(free) ? free : null,
    fseventsdGiB: sample.fseventsd?.gib ?? null, fseventsdPid: sample.fseventsd?.pid ?? null,
    runningJobs: sample.runningJobs, jobIds: sample.jobIds, activity: sample.activity })}`;
}

function episodeDecision(previous, process) {
  if (!process || process.uid !== 0 || !Number.isFinite(process.gib) || process.gib < 0) return { state: previous, notify: false };
  if (process.gib <= RECOVERED_GIB) return { state: undefined, notify: false };
  const state = previous?.pid === process.pid ? previous : { pid: process.pid };
  return { state, notify: process.gib > WARN_GIB && !state.notifiedAt };
}

// The Dec 23-28 leak could not be pinned on a client afterwards: hourly counts do
// not say which app had just started, and macOS had already rotated fseventsd's
// own log (about 10 hours). So record both once per daemon, when growth begins.
const GROWTH_GIB = 0.25; // idle is about 0.005; the measured leak passed this in under an hour
const STARTED_WITHIN_S = 6 * 3600;

const shouldCaptureGrowth = (capturedPid, process) => Boolean(process) && process.uid === 0
  && process.gib >= GROWTH_GIB && process.pid !== capturedPid;

/** `ps -axo pid=,etime=,comm=` rows started recently but not just now. Names only, no paths or arguments. */
function recentStarts(output, nowMs) {
  return String(output || '').split('\n').flatMap((l) => {
    const m = /^\s*(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.+?)\s*$/.exec(l);
    if (!m) return [];
    const age = Number(m[2] || 0) * 86400 + Number(m[3] || 0) * 3600 + Number(m[4]) * 60 + Number(m[5]);
    if (age < 300 || age > STARTED_WITHIN_S) return [];
    return [{ pid: Number(m[1]), name: m[6].split('/').pop(), at: new Date(nowMs - age * 1000).toISOString() }];
  }).sort((a, b) => (a.at < b.at ? -1 : 1)).slice(-150);
}

/** fseventsd's own errors, grouped, most frequent first. Pids stay: they name the client. */
function daemonErrors(output) {
  const seen = new Map();
  for (const l of String(output || '').split('\n')) {
    const m = /\[com\.apple\.fsevents:daemon\]\s+(.+)$/.exec(l);
    if (!m) continue;
    const text = m[1].replace(/0x[0-9a-f]+/gi, '0x').slice(0, 200);
    seen.set(text, (seen.get(text) || 0) + 1);
  }
  return [...seen].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([text, n]) => ({ n, text }));
}

function growthLog(process, nowMs, exec = execFileSync) {
  const run = (bin, args) => {
    try { return exec(bin, args, { encoding: 'utf8', timeout: 45000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { return null; } // null in the log means unreadable, [] means nothing found
  };
  const ps = run('/bin/ps', ['-axo', 'pid=,etime=,comm=']);
  const log = run('/usr/bin/log', ['show', '--last', '3h', '--style', 'compact', '--predicate', 'process == "fseventsd" AND messageType == error']);
  return `MAC-MEMORY-GROWTH ${JSON.stringify({ at: new Date(nowMs).toISOString(), fseventsdGiB: process.gib, fseventsdPid: process.pid,
    started: ps === null ? null : recentStarts(ps, nowMs), errors: log === null ? null : daemonErrors(log) })}`;
}

function noticeArgs(sample) {
  return ['create', 'Mac Studio: clear the returning file-tracker memory leak', '--priority', '1',
    // Retries must reuse this daemon's card, but a new daemon needs a fresh
    // owner task even if an older episode's card is still open or answered.
    '--park', "Needs Tom's Mac password", '--condition-key', `mac-fseventsd-memory-${sample.fseventsd.pid}`,
    '--new-anyway', 'A new daemon episode needs its own owner task; the condition key deduplicates retries.',
    '--source', 'gc-merged-worktrees',
    '--notes', [
      // person-hold-ok: clearing this system process requires Tom's Mac password, which automation does not have.
      'DECISION NEEDED: Clear the Mac Studio file-tracker memory leak?',
      `In plain words: fseventsd, the built-in file-change tracker, is using ${sample.fseventsd.gib.toFixed(2)} GiB, above the ${WARN_GIB} GiB early-warning threshold. It can fill the disk and block app builds again.`,
      "Why this is your call: it needs your Mac password. Automation will not stop the process.",
      // The owner email renders labelled steps only. Keep the command plain:
      // inline code is stripped by the decision parser.
      'Owner step 1: Open Terminal on the Mac Studio.',
      'Owner step 2: Type this line and enter your Mac password: sudo killall fseventsd',
      'Owner step 3: Do not restart the Mac remotely: FileVault leaves it at a password screen. macOS starts fseventsd again automatically.',
      'My recommendation: Clear the process memory now, which cleared the previous leak without restarting the Mac.',
      'Default: nothing is stopped.',
      '',
      'Background: BRO-10180, BRO-9646. After the owner acts, check the next hourly MAC-MEMORY log for recovery. To name the cause, read the MAC-MEMORY-GROWTH line in data/audit/worktree-gc.log on the Mac: apps started just before growth began, and the errors fseventsd logged.',
    ].join('\n')];
}

module.exports = { sampleMacMemory, memoryLog, episodeDecision, noticeArgs, shouldCaptureGrowth, recentStarts, daemonErrors, growthLog };
