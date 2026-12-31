// BRO-10386: production published 75 to 92 times a day against a limit of 60 (check-deploy-frequency.js).
// Closed-loop replay of three real days (2026-12-27, 29, 30) through the REAL deploy rules: every recorded trigger, the
// real landing times of site code, private data pending all day (as it was), a 14 min build (measured median) and
// 2 min before Vercel reports a deploy READY. A stopped run dispatches a follow-up, as the workflow does.
// The old rules replay to 134, 131 and 99 publishes (worse than real life, which also lost runs to failures and to the
// one-at-a-time gate queue), so the replay errs on the strict side.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decide, resolveGateTiming, codeChangedFlag, URGENT_SOURCES } = require('../../scripts/lib/should-deploy-gate.js');
const { resolveUrgency } = require('../../scripts/lib/deploy-reveal.js');
const { redundantRoutineDeploy, decide: supersede, PASSED_STEP } = require('../../scripts/lib/deploy-coalesce.js');

const days = JSON.parse(readFileSync(new URL('../fixtures/deploy-triggers-2026-12.json', import.meta.url), 'utf8'));
const { minIntervalSec, codeMinIntervalSec, backstopSec } = resolveGateTiming({});
const LIMIT = 60; // DEPLOY_FREQ_MAX in check-deploy-frequency.js
const BUILD = 14, UPLOAD = 2, READY = 2;
const T0 = Date.UTC(2026, 11, 27);
const ms = (m) => T0 + m * 60e3;
const sha = (m) => Math.round((m + 1000) * 10).toString(16).padStart(40, '0');

function replay(day) {
  const live = [{ created: day.liveAtStartMin, readyAt: day.liveAtStartMin, head: day.liveAtStartMin - BUILD, url: 'start.vercel.app' }];
  const runs = [];
  const queue = day.triggers.map(([t, kind, source, reveal]) => ({ t, step: 'gate', kind, source: source === '-' ? '' : source, reveal }));
  let nextId = 1, stopped = 0;
  const waits = [], reveals = [];
  const push = (e) => { let i = queue.findIndex((q) => q.t > e.t); if (i < 0) i = queue.length; queue.splice(i, 0, e); };
  while (queue.length) {
    const e = queue.shift();
    if (e.step === 'gate') {
      const base = live.filter((d) => d.readyAt <= e.t).sort((a, b) => b.created - a.created)[0];
      const ageSec = (e.t - base.created) * 60;
      const codeDirty = day.codeCommits.some((c) => c > base.head && c <= e.t);
      // workflow_run (rebuild-fast) and pre-warm runs are urgent triggers; so are the listed sources.
      const urgentTrigger = e.kind === 'w' || e.kind === 'p' || URGENT_SOURCES.includes(e.source);
      const alwaysShip = e.reveal === 'always';
      const reveal = { reveal: !!e.reveal || codeDirty, reason: e.reveal || (codeDirty ? 'code' : 'no-visible-change') };
      const urgency = resolveUrgency({ urgent: urgentTrigger, alwaysShip, baselineSha: sha(base.head), headSha: sha(e.t), reveal, baselineAgeSec: ageSec, codeMinIntervalSec });
      const eventName = urgency.urgent ? 'workflow_dispatch' : 'schedule';
      const input = { eventName, gateDisabled: false, baselineSha: sha(base.head), headSha: sha(e.t), deployAgeSec: ageSec, diffResult: 'dirty', dataDiffResult: 'dirty', codeDiffResult: codeDirty ? 'dirty' : 'clean', minIntervalSec, codeMinIntervalSec, backstopSec, reviewReveal: false };
      const d = decide(input);
      if (e.reveal) reveals.push({ t: e.t, shipped: d.proceed && urgency.urgent });
      if (!d.proceed) continue;
      const run = { id: nextId++, start: e.t, urgent: urgency.urgent, prewarm: e.kind === 'p', reason: d.reason, base, codeChanged: codeChangedFlag({ gateDisabled: false, urgent: urgency.urgent, proceed: true, baselineSha: sha(base.head), headSha: sha(e.t), codeDiffResult: input.codeDiffResult }), state: 'building' };
      runs.push(run);
      push({ t: e.t + BUILD, step: 'built', run });
    } else if (e.step === 'built') {
      const { run } = e;
      if (run.state !== 'building') continue;
      const active = runs.filter((r) => r.state === 'building' || r.state === 'uploading');
      const apiRuns = active.map((r) => ({ id: r.id, status: 'in_progress', head_branch: 'main', head_sha: sha(r.start), display_title: r.prewarm ? 'Deploy to Vercel (pre-warm for run 1)' : r.urgent ? 'Deploy to Vercel (urgent)' : 'Deploy to Vercel' }));
      const jobsByRun = Object.fromEntries(active.map((r) => [r.id, [{ name: 'should-deploy', status: 'completed', conclusion: 'success' }, { name: 'deploy', status: 'in_progress', steps: [{ name: PASSED_STEP, status: r.state === 'uploading' ? 'in_progress' : 'pending' }] }]]));
      const v = redundantRoutineDeploy({
        urgent: String(run.urgent), reason: run.reason, codeChanged: String(run.codeChanged), selfRunId: run.id, runs: apiRuns, jobsByRun,
        deployments: live.filter((d) => d.created <= e.t).map((d) => ({ url: d.url, created: ms(d.created), state: d.readyAt <= e.t ? 'READY' : 'BUILDING', meta: { githubCommitSha: sha(d.head) } })),
        baselineUrl: run.base.url, baselineCreatedMs: ms(run.base.created), headSha: sha(run.start), isAncestor: (a, b) => parseInt(a, 16) <= parseInt(b, 16),
        // Private data moves about every 30 min and the gate-to-checkout gap is about 2, so 1 build in 14 holds newer reviews.
        builtBlob: run.id % 14 === 0 ? 'late' : 'seen', noRevealBlob: 'seen',
        codeFloorMs: codeMinIntervalSec * 1000, nowMs: ms(e.t),
      });
      if (v.stop) { run.state = 'stopped'; stopped++; push({ t: e.t + 1, step: 'gate', kind: 'd', source: 'deferred', reveal: '' }); continue; }
      if (!run.prewarm) {
        const cut = supersede({ selfRunId: run.id, selfUrgent: run.urgent, runs: apiRuns, jobsByRun }).cancel;
        for (const r of runs) if (cut.includes(r.id)) r.state = 'cancelled';
      }
      run.state = 'uploading';
      push({ t: e.t + UPLOAD, step: 'up', run });
    } else {
      e.run.state = 'done';
      live.push({ created: e.t, readyAt: e.t + READY, head: e.run.start, url: `r${e.run.id}.vercel.app` });
    }
  }
  const published = live.slice(1).filter((d) => d.created < 1440);
  for (const c of day.codeCommits.filter((x) => x > 0 && x < 1300)) {
    const up = live.slice(1).filter((d) => d.head >= c).sort((a, b) => a.created - b.created)[0];
    waits.push(up ? up.created - c : Infinity);
  }
  // Reaching visitors, not just passing the gate: a publish built after the reveal, within one build and one upload.
  for (const r of reveals) r.live = live.some((d) => d.head >= r.t && d.created <= r.t + BUILD + UPLOAD + 1);
  return { published: published.length, stopped, builds: runs.length, reveals, waits: waits.sort((a, b) => a - b) };
}

for (const [date, day] of Object.entries(days)) {
  test(`BRO-10386 replay ${date}: ${day.published} real publishes come in at or under ${LIMIT}`, () => {
    const r = replay(day);
    const mid = r.waits[r.waits.length >> 1];
    console.log(`# ${date}: real ${day.published}, replayed ${r.published}, stopped builds ${r.stopped} of ${r.builds}, code landing to live median ${mid} max ${r.waits.at(-1)} min, reveals ${r.reveals.length}`);
    assert.ok(day.published > LIMIT, 'the recorded day was over the limit');
    assert.ok(r.published <= LIMIT, `${r.published} publishes`);
    assert.ok(r.published >= 15, `${r.published} publishes: the replay itself has gone wrong`);
    assert.deepEqual(r.reveals.filter((x) => !x.shipped), [], 'every recorded review reveal still ships the moment it is seen');
    assert.deepEqual(r.reveals.filter((x) => !x.live), [], 'and is published by the first build that could carry it');
    assert.ok(r.waits.at(-1) <= 90, `slowest code landing took ${r.waits.at(-1)} min`);
    // A stopped run costs CI time, not a publish. The old rules ran 170, 198 and 188 builds in this same replay.
    assert.ok(r.builds <= 200, `${r.builds} builds started`);
  });
}
