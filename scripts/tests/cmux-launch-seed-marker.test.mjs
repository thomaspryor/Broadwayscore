// scripts/tests/cmux-launch-seed-marker.test.mjs
//
// BRO-9054. A launch verified by the BRO-2885 seed-signature tie-breaker (wrapper
// gone, cmux tag alive, a claude carrying the seed's first line) used to journal
// the cmd-file marker of a wrapper already known to be gone, so
// dispatch-ledger.wrapperVouchesAlive could never vouch for it later. It now
// journals an encoded marker (seed signature + that claude's start instant) which
// makeSeedProcessProbe resolves against ps with a TWO-sided start-time match.
//
// Everything here drives the real exports (rule 15). The ps table is the
// existing sampleFn seam; the clock is the new nowFn seam.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cl = require('../lib/cmux-launch.js');
const ledger = require('../lib/dispatch-ledger.js');

const SEED = 'Work on BRO-9054: fix the dead wrapper marker\nrest of the prompt';
const SIG = cl.seedSignatureOf(SEED);
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const claudeLine = (etime, seedFirst = SIG) => `${etime} /usr/local/bin/claude --model sonnet ${seedFirst}`;

test('encode/decode round-trips awkward signatures and rejects everything else', () => {
  for (const sig of [SIG, 'Fix 100% of the café: "quotes" & colons', 'a:b:c:d:e:f:g:h:i:j:k']) {
    const m = cl.encodeSeedMarker(sig, NOW);
    assert.deepEqual(cl.decodeSeedMarker(m), { signature: sig, startMs: NOW });
  }
  for (const bad of [null, undefined, '', 'bsc-cmd-x-abc.sh', 'claude-seed:v2:123:abc', 'claude-seed:v1:12:abc', 'claude-seed:v1:1765281600000:%E0%A4%A']) {
    assert.equal(cl.decodeSeedMarker(bad), null, String(bad));
  }
  assert.equal(cl.encodeSeedMarker('', NOW), null);
  assert.equal(cl.encodeSeedMarker(SIG, NaN), null);
});

test('probe vouches for the claude that verified the launch, long after launch', () => {
  // claude started at NOW - 3h; the probe runs 3h later at NOW.
  const startMs = NOW - 3 * 3600 * 1000;
  const marker = cl.encodeSeedMarker(SIG, startMs);
  const probe = cl.makeSeedProcessProbe(() => claudeLine('03:00:02'), () => NOW);
  assert.equal(probe(marker), true);
});

test('a NEWER claude with the same first line cannot vouch for an older dead launch', () => {
  // The reviewer's scenario: launch A (dead husk) journaled start NOW-3h. A later
  // re-dispatch B of the same card started 1h ago and is alive. One-sided
  // "younger than launch" bounds would accept B; the two-sided bound must not.
  const marker = cl.encodeSeedMarker(SIG, NOW - 3 * 3600 * 1000);
  const probe = cl.makeSeedProcessProbe(() => claudeLine('01:00:00'), () => NOW);
  assert.equal(probe(marker), false);
});

test('an OLDER claude with the same first line cannot vouch either', () => {
  const marker = cl.encodeSeedMarker(SIG, NOW - 3600 * 1000);
  const probe = cl.makeSeedProcessProbe(() => claudeLine('05:00:00'), () => NOW);
  assert.equal(probe(marker), false);
});

test('start-time tolerance: 2s apart vouches, 4s apart does not', () => {
  const marker = cl.encodeSeedMarker(SIG, NOW - 600 * 1000);
  const at = etime => cl.makeSeedProcessProbe(() => claudeLine(etime), () => NOW)(marker);
  assert.equal(at('09:58'), true);  // started 2s after the journaled instant
  assert.equal(at('10:02'), true);  // 2s before
  assert.equal(at('09:56'), false); // 4s after
  assert.equal(at('10:04'), false); // 4s before
});

test('picks the right claude out of a table holding several', () => {
  const marker = cl.encodeSeedMarker(SIG, NOW - 600 * 1000);
  const table = [claudeLine('02:00:00'), claudeLine('10:01'), claudeLine('00:30')].join('\n');
  assert.equal(cl.makeSeedProcessProbe(() => table, () => NOW)(marker), true);
});

test('a non-claude process carrying the seed text does not count', () => {
  const marker = cl.encodeSeedMarker(SIG, NOW - 600 * 1000);
  const probe = cl.makeSeedProcessProbe(() => `10:00 tail -f /tmp/log ${SIG}`, () => NOW);
  assert.equal(probe(marker), false);
});

test('ps failure fails closed for encoded markers', () => {
  const marker = cl.encodeSeedMarker(SIG, NOW);
  const probe = cl.makeSeedProcessProbe(() => { throw new Error('ps wedged'); }, () => NOW);
  assert.equal(probe(marker), false);
});

test('plain wrapper markers behave as before, in the same etime-prefixed sample', () => {
  const probe = cl.makeSeedProcessProbe(() => '00:12 bash /tmp/bsc-cmd-task-1-ab12.sh\n00:05 sleep 1', () => NOW);
  assert.equal(probe('bsc-cmd-task-1-ab12.sh'), true);
  assert.equal(probe('bsc-cmd-task-1-zzzz.sh'), false);
});

test('one ps sample serves encoded and plain markers (memoized)', () => {
  let calls = 0;
  const probe = cl.makeSeedProcessProbe(() => { calls += 1; return claudeLine('10:00'); }, () => NOW);
  probe(cl.encodeSeedMarker(SIG, NOW - 600 * 1000));
  probe('bsc-cmd-x.sh');
  probe(cl.encodeSeedMarker(SIG, NOW - 1));
  assert.equal(calls, 1);
});

test('the ledger predicate accepts an encoded marker and keeps its kill switch', () => {
  const startMs = NOW - 600 * 1000;
  const launch = { marker: cl.encodeSeedMarker(SIG, startMs) };
  const probe = () => cl.makeSeedProcessProbe(() => claudeLine('10:00'), () => NOW);
  assert.equal(ledger.wrapperVouchesAlive(launch, probe()), true);
  process.env.DEAD_WRAPPER_CHECK_DISABLED = '1';
  try { assert.equal(ledger.wrapperVouchesAlive(launch, probe()), false); }
  finally { delete process.env.DEAD_WRAPPER_CHECK_DISABLED; }
});

test('claudeStartTimes derives start instants from etime', () => {
  const table = [claudeLine('01:00'), claudeLine('1-00:00:00'), `02:00 vim ${SIG}`].join('\n');
  assert.deepEqual(cl.claudeStartTimes(table, SIG, NOW), [NOW - 60000, NOW - 86400000]);
});

// ---- end to end: the real launch path journals the encoded marker ----------
import path from 'node:path';
import os from 'node:os';
import { mock } from 'node:test';
const cmuxws = require('../lib/cmux-workspaces.js');
const REPO_ROOT = path.resolve(new URL('../..', import.meta.url).pathname);

function launchWith({ probes = {}, seed = SEED }) {
  let polls = 0;
  let t = 0; // fake clock, 5 simulated seconds per poll (same shape as cmux-launch-reclaim.test.mjs)
  const journalPath = path.join(os.tmpdir(), `bsc-seed-marker-journal-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  const listMock = mock.method(cmuxws, 'listWorkspaces', () => []);
  try {
    return cl.launchCmuxSession({
      title: 'seed marker', seed, seedKey: 'bro-9054-e2e', workKey: 'bro-9054-e2e',
      cwd: REPO_ROOT, model: 'sonnet', focus: false, skipAuthPreflight: true,
      verifyTimeoutSec: 30, lateAdoptSec: 0, journalPath,
      probes: {
        // wrapper seen on the first poll, gone afterwards; cmux tag alive
        wrapperAlive: () => (++polls === 1), claudeTagAlive: () => polls >= 3, // wrapper debounce: 2 missed polls (WRAPPER_MISS_STREAK) before it counts as gone
        wake: () => {}, intervalSec: 0, now: () => { const v = t; t += 5000; return v; }, idleSec: () => 0, cmuxExists: () => true,
        terminalSurfaceAlive: () => true, workspaceListed: () => true, listedSleep: () => {},
        terminalCapacity: () => ({ hasCapacity: true, known: false, liveRuntimes: null, ceiling: null, reason: 'stubbed', surfaces: null }),
        recordCapacityOutcome: () => ({ ceiling: null, changed: false, reason: 'stubbed' }),
        listWorkspaces: () => [], crownAlive: () => true,
        newWorkspace: () => ({ status: 0, stdout: 'OK workspace:9054\n', stderr: '' }),
        seedProcessAlive: () => true,
        ...probes,
      },
    });
  } finally {
    listMock.mock.restore();
    try { fs.unlinkSync(journalPath); } catch { /* cleanup */ }
  }
}
import fs from 'node:fs';

test('seed-signature-verified launch journals the encoded marker, not the dead wrapper marker', () => {
  const startMs = NOW - 42000;
  const res = launchWith({ probes: { seedClaudeStart: (sig) => { assert.equal(sig, SIG); return startMs; } } });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(cl.decodeSeedMarker(res.marker), { signature: SIG, startMs });
});

test('ambiguous or unavailable claude start keeps the plain cmd marker (no worse than before)', () => {
  for (const seedClaudeStart of [() => null, () => { throw new Error('boom'); }]) {
    const res = launchWith({ probes: { seedClaudeStart } });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(cl.decodeSeedMarker(res.marker), null);
    assert.match(res.marker, /^bsc-cmd-/);
  }
});

test('a launch whose wrapper is still alive keeps the cmd marker', () => {
  const res = launchWith({ probes: { wrapperAlive: () => true, claudeTagAlive: () => true, seedClaudeStart: () => { throw new Error('must not be asked'); } } });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.match(res.marker, /^bsc-cmd-/);
});

// ship-check fixes (BRO-9054) ------------------------------------------------

test('a probe held across a long sweep still vouches: the clock is read at sample time', () => {
  const startMs = NOW - 600000;
  let clock = NOW;
  const probe = cl.makeSeedProcessProbe(() => claudeLine('10:00'), () => clock);
  const marker = cl.encodeSeedMarker(SIG, startMs);
  assert.equal(probe(marker), true);
  clock += 60000; // the sweep keeps going for another minute
  assert.equal(probe(marker), true, 'ages are relative to the ps sample, not to the later clock read');
});

test('the verification sample itself supplies the claude start (no second ps lookup)', () => {
  const startMs = NOW - 42000;
  const res = launchWith({ probes: {
    seedProcessAlive: (sig, age, info) => { info.startMs = startMs; return true; },
    seedClaudeStart: () => { throw new Error('second lookup must not run'); },
  } });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(cl.decodeSeedMarker(res.marker), { signature: SIG, startMs });
});

test('an ambiguous verification sample (null start) keeps the cmd marker and warns', () => {
  const errs = [];
  const orig = console.error;
  console.error = (...a) => { errs.push(a.join(' ')); };
  let res;
  try {
    res = launchWith({ probes: { seedProcessAlive: (sig, age, info) => { info.startMs = null; return true; } } });
  } finally { console.error = orig; }
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.match(res.marker, /^bsc-cmd-/);
  assert.ok(errs.some(e => /could not pin its claude start/.test(e)), errs.join('\n'));
});

test('a signature split mid surrogate pair gets no encoded marker instead of throwing', () => {
  const lone = 'x'.repeat(79) + '\uD83D';
  assert.equal(cl.encodeSeedMarker(lone, NOW), null);
});

test('an explicit null start from the verification sample is final: the second lookup does not run', () => {
  const res = launchWith({ probes: {
    seedProcessAlive: (sig, age, info) => { info.startMs = null; return true; },
    seedClaudeStart: () => { throw new Error('second lookup must not run'); },
  } });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.match(res.marker, /^bsc-cmd-/);
});
