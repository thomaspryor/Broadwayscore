'use strict';
// BRO-10180: sampled by the existing hourly low-disk check, even on a healthy disk.
const { execFileSync } = require('child_process');
const { parseTopProcess, FSEVENTSD_RECOVERY } = require('./swap-pressure.js');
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

function noticeArgs(sample) {
  return ['create', 'Mac Studio: clear the returning file-tracker memory leak', '--priority', '1',
    '--park', "Needs Tom's Mac password", '--condition-key', 'mac-fseventsd-memory', '--source', 'gc-merged-worktrees',
    '--notes', [
      // person-hold-ok: clearing this system process requires Tom's Mac password, which automation does not have.
      'DECISION NEEDED: Clear the Mac Studio file-tracker memory leak?',
      `In plain words: fseventsd, the built-in file-change tracker, is using ${sample.fseventsd.gib.toFixed(2)} GiB, above the ${WARN_GIB} GiB early-warning threshold. It can fill the disk and block app builds again.`,
      "Why this is your call: it needs your Mac password. Automation will not stop the process.",
      FSEVENTSD_RECOVERY,
      "Option A - I'll type the line: clear the process memory now.",
      'Option B - Wait: the leak may keep growing and block app tests.',
      'My recommendation: Option A, which cleared the previous leak without restarting the Mac.',
      'Default: nothing is stopped.',
      '',
      'Background: BRO-10180, BRO-9646. After the owner acts, check the next hourly MAC-MEMORY log for recovery. The underlying cause remains unproven.',
    ].join('\n')];
}

module.exports = { sampleMacMemory, memoryLog, episodeDecision, noticeArgs };
