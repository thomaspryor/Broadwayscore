import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseCriticalCronEntries, decideRedispatches, shouldThrottle, acceptsRedispatch, redispatchBandHours, redispatchRunTitle, lateRule, lastRunCreatedAt, missedRun, isScheduleDead, LATE_SCHEDULE_DEAD_DAYS, DEFAULT_MAX_PER_SWEEP } = require('./re-dispatcher.js');

const { extractCrons } = require('./cron-coverage.js');

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const NOW = Date.parse('2026-10-12T10:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3600000).toISOString();
const DISPATCH_ONLY = 'on:\n  schedule:\n    - cron: \'37 * * * *\'\n  workflow_dispatch:\n';
const DISPATCHABLE = DISPATCH_ONLY + '    inputs:\n      redispatched:\n        default: \'false\'\n';

function entry(workflow, maxHours, months = null) {
  return { workflow, maxHours, name: workflow.replace('.yml', ''), months };
}

test('parses the live CRITICAL_CRONS registry, including the two BRO-4282 crons', () => {
  const yaml = fs.readFileSync(path.join(ROOT, '.github/workflows/check-cron-health.yml'), 'utf8');
  const entries = parseCriticalCronEntries(yaml);
  assert.ok(entries.length > 40, `expected the full registry, got ${entries.length}`);
  const byWf = Object.fromEntries(entries.map((e) => [e.workflow, e]));
  assert.equal(byWf['audit-aggregator-gap.yml'].maxHours * 60, 720); // BRO-3867: 12h band
  assert.ok(byWf['clear-stale-wrong-production-flags.yml'], 'clear-stale-wrong-production-flags.yml must be in CRITICAL_CRONS');
  for (const e of entries) {
    const wf = path.join(ROOT, '.github/workflows', e.workflow);
    assert.ok(fs.existsSync(wf), `${e.workflow} listed but missing`);
  }
});

test('BRO-3867/BRO-6751: workflows with a tighter re-dispatch band declare it', () => {
  const yaml = fs.readFileSync(path.join(ROOT, '.github/workflows/check-cron-health.yml'), 'utf8');
  const byWf = Object.fromEntries(parseCriticalCronEntries(yaml).map((e) => [e.workflow, e]));
  const want = { 'audit-aggregator-gap.yml': 1, // BRO-6751: throughput band, see the yml
     'check-opening-night-drift.yml': 2, 'opening-night-checklist.yml': 3, 'opening-night-express-retry-check.yml': 3, 'social-autopost.yml': 1,
     'reconcile-broadcast-state.yml': 6, // BRO-7623
     'publish-show-refresh.yml': 0.5, // BRO-8233
     'social-video.yml': 4 }; // BRO-9187: its schedule went 3 days without a run, unnoticed
  for (const [wf, h] of Object.entries(want)) {
    const text = fs.readFileSync(path.join(ROOT, '.github/workflows', wf), 'utf8');
    assert.ok(acceptsRedispatch(text), `${wf} must accept redispatch`);
    assert.equal(redispatchBandHours(text, byWf[wf].maxHours), h, wf);
  }
});

test('commented-out entries are ignored; seasonal months parse', () => {
  const yaml = '#  "a.yml|3|A"\n  CRITICAL_CRONS=(\n    "b.yml|36|B"\n    "c.yml|72|C|4-6"\n  )';
  assert.deepEqual(parseCriticalCronEntries(yaml).map((e) => [e.workflow, e.months]), [['b.yml', null], ['c.yml', [4, 6]]]);
});

test('dispatches when no run of any event was created within the band', () => {
  const { dispatch } = decideRedispatches({
    entries: [entry('audit-aggregator-gap.yml', 3)],
    lastRuns: { 'audit-aggregator-gap.yml': { lastCreatedAt: hoursAgo(3.5) } },
    workflowYaml: { 'audit-aggregator-gap.yml': DISPATCHABLE },
    now: NOW,
  });
  assert.deepEqual(dispatch.map((d) => d.workflow), ['audit-aggregator-gap.yml']);
  assert.equal(dispatch[0].hoursSince, 3.5);
});

test('does not dispatch inside the band (the re-dispatched run itself resets the clock)', () => {
  const { dispatch } = decideRedispatches({
    entries: [entry('clear-stale-wrong-production-flags.yml', 36)],
    lastRuns: { 'clear-stale-wrong-production-flags.yml': { lastCreatedAt: hoursAgo(25) } },
    workflowYaml: { 'clear-stale-wrong-production-flags.yml': DISPATCHABLE },
    now: NOW,
  });
  assert.equal(dispatch.length, 0);
});

test('feedback gets a sweep of lead time before its one-hour deadline', () => {
  const entries = [entry('process-feedback.yml', 13), entry('other.yml', 13)];
  const yaml = DISPATCHABLE + '# redispatch-after-hours: 1\n';
  const { dispatch } = decideRedispatches({
    entries,
    lastRuns: Object.fromEntries(entries.map(e => [e.workflow, { lastCreatedAt: hoursAgo(0.75) }])),
    workflowYaml: Object.fromEntries(entries.map(e => [e.workflow, yaml])),
    now: NOW,
  });
  assert.deepEqual(dispatch.map(d => d.workflow), ['process-feedback.yml']);
});

test('a failed run query is unknown, never stale', () => {
  const { dispatch, skipped } = decideRedispatches({
    entries: [entry('a.yml', 3)],
    lastRuns: { 'a.yml': { lastCreatedAt: null, error: true } },
    workflowYaml: { 'a.yml': DISPATCHABLE },
    now: NOW,
  });
  assert.equal(dispatch.length, 0);
  assert.equal(skipped[0].reason, 'run query failed');
});

test('skips: no dispatch trigger, not opted in, disabled, out of season, never ran', () => {
  const entries = [entry('nodisp.yml', 3), entry('opt.yml', 3), entry('off.yml', 3), entry('tony.yml', 3, [4, 6]), entry('never.yml', 3)];
  const old = { lastCreatedAt: hoursAgo(100) };
  const { dispatch, skipped } = decideRedispatches({
    entries,
    lastRuns: { 'nodisp.yml': old, 'opt.yml': old, 'off.yml': old, 'tony.yml': old, 'never.yml': { lastCreatedAt: null } },
    workflowYaml: {
      'nodisp.yml': "on:\n  schedule:\n    - cron: '0 1 * * *'\n",
      'opt.yml': DISPATCH_ONLY,
      'off.yml': DISPATCHABLE,
      'tony.yml': DISPATCHABLE,
      'never.yml': DISPATCHABLE,
    },
    states: { 'off.yml': 'disabled_manually' },
    now: NOW,
  });
  assert.equal(dispatch.length, 0);
  assert.deepEqual(Object.fromEntries(skipped.map((s) => [s.workflow, s.reason])), {
    'nodisp.yml': 'no workflow_dispatch trigger',
    'opt.yml': 'not opted in (no redispatched input)',
    'off.yml': 'state disabled_manually',
    'tony.yml': 'out of season',
    'never.yml': 'no runs on record',
  });
  assert.equal(acceptsRedispatch(DISPATCH_ONLY + '    inputs:\n      redispatched_at:\n'), false, 'only the exact input name opts in');
});

test('redispatch-after-hours tightens the band, never loosens it', () => {
  assert.equal(redispatchBandHours('# redispatch-after-hours: 26\n', 36), 26);
  assert.equal(redispatchBandHours('# redispatch-after-hours: 48\n', 36), 36);
  assert.equal(redispatchBandHours('', 36), 36);
  const { dispatch } = decideRedispatches({
    entries: [entry('d.yml', 36)],
    lastRuns: { 'd.yml': { lastCreatedAt: hoursAgo(27) } },
    workflowYaml: { 'd.yml': DISPATCHABLE + '# redispatch-after-hours: 26\n' },
    now: NOW,
  });
  assert.deepEqual(dispatch.map((d) => [d.workflow, d.maxHours]), [['d.yml', 26]]);
});

test('a schedule with no scheduled run in 7 days is flagged dead', () => {
  assert.equal(isScheduleDead(null, NOW), true);
  assert.equal(isScheduleDead(hoursAgo(24 * 8), NOW), true);
  assert.equal(isScheduleDead(hoursAgo(30), NOW), false);
});

test('BRO-8233: a never-fired schedule is not dead while the workflow is under 7 days old', () => {
  assert.equal(isScheduleDead(null, NOW, hoursAgo(4)), false);
  assert.equal(isScheduleDead(null, NOW, hoursAgo(24 * 2)), false);
  assert.equal(isScheduleDead(null, NOW, hoursAgo(24 * 8)), true);
  // created_at unknown (workflow listing failed) or unparseable: still dead, never silently healthy.
  assert.equal(isScheduleDead(null, NOW, undefined), true);
  assert.equal(isScheduleDead(null, NOW, 'not-a-date'), true);
  // The grace never covers a schedule that did fire and then stopped.
  assert.equal(isScheduleDead(hoursAgo(24 * 8), NOW, hoursAgo(4)), true);
});

test('every live opted-in workflow treats redispatched=true as its scheduled run', () => {
  const dir = path.join(ROOT, '.github/workflows');
  const yaml = fs.readFileSync(path.join(dir, 'check-cron-health.yml'), 'utf8');
  const opted = parseCriticalCronEntries(yaml).filter((e) => acceptsRedispatch(fs.readFileSync(path.join(dir, e.workflow), 'utf8')));
  assert.ok(opted.length >= 2, `expected the BRO-4282 crons opted in, got ${opted.map((e) => e.workflow)}`);
  for (const e of opted) {
    // Comments do not count: a mention in a comment must not satisfy the check.
    const text = fs.readFileSync(path.join(dir, e.workflow), 'utf8').replace(/^\s*#.*$/gm, '');
    // Any branch on how the run started must also consult the flag.
    if (/github\.event_name|github\.event\.schedule/.test(text)) {
      assert.match(text, /inputs\.redispatched/, `${e.workflow} branches on its trigger but never reads inputs.redispatched`);
    }
  }
});

test('caps a burst at maxPerSweep, most overdue relative to its band first', () => {
  const entries = [entry('a.yml', 36), entry('b.yml', 3), entry('c.yml', 10), entry('d.yml', 5)];
  const lastRuns = { 'a.yml': { lastCreatedAt: hoursAgo(40) }, 'b.yml': { lastCreatedAt: hoursAgo(12) }, 'c.yml': { lastCreatedAt: hoursAgo(11) }, 'd.yml': { lastCreatedAt: hoursAgo(15) } };
  const workflowYaml = Object.fromEntries(entries.map((e) => [e.workflow, DISPATCHABLE]));
  const { dispatch, skipped } = decideRedispatches({ entries, lastRuns, workflowYaml, now: NOW, maxPerSweep: 2 });
  assert.deepEqual(dispatch.map((d) => d.workflow), ['b.yml', 'd.yml']);
  assert.deepEqual(skipped.map((s) => s.workflow).sort(), ['a.yml', 'c.yml']);
});

// BRO-7402: widened to bands <= 2h. The sort ranks by overdue/band, so a 2h-band workflow at 2.5h (1.25) outranks the
// 1h gap audit at 1.2h (1.2): 2h bands compete for the same slots.
test('BRO-6751: the per-sweep cap exceeds the live count of opted-in bands <= 2h', () => {
  const dir = path.join(ROOT, '.github/workflows');
  const entries = parseCriticalCronEntries(fs.readFileSync(path.join(dir, 'check-cron-health.yml'), 'utf8'));
  const tight = entries.filter((e) => {
    const text = fs.readFileSync(path.join(dir, e.workflow), 'utf8');
    return acceptsRedispatch(text) && redispatchBandHours(text, e.maxHours) <= 2;
  }).map((e) => e.workflow);
  assert.ok(tight.includes('audit-aggregator-gap.yml'), `expected the gap audit among tight bands, got ${tight}`);
  assert.ok(DEFAULT_MAX_PER_SWEEP > tight.length,
    `per-sweep cap ${DEFAULT_MAX_PER_SWEEP} must exceed the ${tight.length} opted-in workflows with a band <= 2h (${tight.join(', ')}); raise it in re-dispatcher.js`);
});

test('throttle: one sweep per fixed 30-min window, never starved by a stream of throttled runs', () => {
  assert.equal(shouldThrottle({ prevRunCreatedAt: '2026-10-12T10:01:00Z', myCreatedAt: '2026-10-12T10:20:00Z' }), true);
  assert.equal(shouldThrottle({ prevRunCreatedAt: '2026-10-12T10:20:00Z', myCreatedAt: '2026-10-12T10:31:00Z' }), false);
  // Runs every 5 min forever: each new window still gets its first sweep.
  let sweeps = 0;
  for (let m = 5; m <= 120; m += 5) {
    const prev = new Date(NOW + (m - 5) * 60000).toISOString();
    const mine = new Date(NOW + m * 60000).toISOString();
    if (!shouldThrottle({ prevRunCreatedAt: prev, myCreatedAt: mine })) sweeps++;
  }
  assert.equal(sweeps, 4);
  assert.equal(shouldThrottle({ prevRunCreatedAt: null, myCreatedAt: '2026-10-12T10:00:00Z' }), false);
});

test('the two reverify scripts are on a weekly schedule with --limit (BRO-4282 AC3)', () => {
  const yaml = fs.readFileSync(path.join(ROOT, '.github/workflows/reverify-cv-promoted-weekly.yml'), 'utf8');
  assert.match(yaml, /cron:\s*'\d+ \d+ \* \* \d'/);
  assert.match(yaml, /reverify-stale-cv-promoted\.js[^\n]*--limit=\$LIMIT/);
  assert.match(yaml, /reverify-nulled-cv-promoted\.js[^\n]*--limit=\$LIMIT/);
  assert.match(yaml, /LIMIT: \$\{\{ inputs\.limit \|\| '\d+' \}\}/, 'scheduled runs need a numeric default limit');
});

test('BRO-6351: owner-facing frequent crons are opted in at 0.75h and a redispatch never sends the roundup', () => {
  const dir = path.join(ROOT, '.github/workflows');
  const byWf = Object.fromEntries(parseCriticalCronEntries(fs.readFileSync(path.join(dir, 'check-cron-health.yml'), 'utf8')).map((e) => [e.workflow, e]));
  for (const wf of ['owner-decision-emails.yml', 'visual-approval-land.yml']) {
    const text = fs.readFileSync(path.join(dir, wf), 'utf8');
    assert.ok(byWf[wf], `${wf} must be in CRITICAL_CRONS`);
    assert.ok(acceptsRedispatch(text), `${wf} must accept redispatch`);
    assert.equal(redispatchBandHours(text, byWf[wf].maxHours), 0.75, wf);
  }
  const live = fs.readFileSync(path.join(dir, 'owner-decision-emails.yml'), 'utf8').replace(/^\s*#.*$/gm, '');
  assert.match(live, /REDISPATCHED: \$\{\{ inputs\.redispatched \}\}/);
  assert.match(live, /\[ "\$ROUNDUP" = "true" \] \|\| \{ \[ "\$REDISPATCHED" != "true" \] && \[ "\$SCHEDULE" = "17 15 \*\/3 \* \*" \]; \}/, 'the schedule-string roundup must be gated on REDISPATCHED != true');
});

test('BRO-8882: a declared run title picks the runs that did the watched job, whatever else the file ran since', () => {
  const T = 'Expected-critics recovery';
  assert.equal(redispatchRunTitle(`x: 1\n# redispatch-run-title: ${T}\n`), T);
  assert.equal(redispatchRunTitle('x: 1\n'), null);
  const run = (h, display_title) => ({ created_at: hoursAgo(h), display_title });
  const runs = [run(2, 'Collect Outlet Reviews (SERP)'), run(40, T), run(64, T)];
  assert.equal(lastRunCreatedAt(runs, T), hoursAgo(40));
  assert.equal(lastRunCreatedAt(runs), hoursAgo(2));
  assert.equal(lastRunCreatedAt([], T), null);
  // Never seen under the title: any run counts, so a fresh title starts once and a broken one cannot loop.
  assert.equal(lastRunCreatedAt([run(2, 'other'), run(9, 'other')], T), hoursAgo(2));
});

test('BRO-8882: the sweep itself dispatches a dropped recovery although other runs of the file are newer (real-size API page)', async () => {
  const os = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redispatch-'));
  const ago = (h) => new Date(Date.now() - h * 3600000).toISOString();
  const pad = 'x'.repeat(40000); // a real run record is ~20-40 KB, so a page is over Node's 1 MB default buffer
  const page = [{ created_at: ago(0), display_title: 'Collect Outlet Reviews (SERP)', pad },
    ...Array.from({ length: 49 }, (_, i) => ({ created_at: ago(40 + i), display_title: 'Expected-critics recovery', pad }))];
  fs.writeFileSync(path.join(dir, 'page.json'), JSON.stringify({ workflow_runs: page }));
  fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\ncase "$2" in\n*collect-outlet-reviews.yml/runs*) cat "${dir}/page.json" ;;\n*) echo '{"workflows":[],"workflow_runs":[]}' ;;\nesac\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_STEP_SUMMARY: '' };
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/cron-redispatch.js'), '--dry-run', '--no-throttle'], { encoding: 'utf8', env });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.match(r.stdout, /would dispatch: Expected Critics Recovery \(collect-outlet-reviews\.yml\): no run created for 40h \(band 32h\)/);
});

// BRO-9749: Monday 2026-12-28 12:20 UTC, with the last runs GitHub really gave us. Every one of these starts ~6h late.
const MONDAY = Date.parse('2026-12-28T12:20:00Z');
const OWNER_EMAIL_FILES = ['ceo-dashboard.yml', 'finance-ingest.yml', 'analyze-traffic-sources.yml'];
const lateSweep = (now, last, files = OWNER_EMAIL_FILES) => {
  const dir = path.join(ROOT, '.github/workflows');
  const entries = parseCriticalCronEntries(fs.readFileSync(path.join(dir, 'check-cron-health.yml'), 'utf8')).filter((e) => files.includes(e.workflow));
  assert.equal(entries.length, files.length, 'each owner email workflow is in CRITICAL_CRONS');
  return decideRedispatches({
    entries, now,
    lastRuns: Object.fromEntries(files.map((f) => [f, { lastCreatedAt: last[f] }])),
    workflowYaml: Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')])),
  }).dispatch;
};
const LAST = { 'ceo-dashboard.yml': '2026-12-27T19:52:34Z', 'finance-ingest.yml': '2026-12-28T10:24:37Z', 'analyze-traffic-sources.yml': '2026-12-22T09:27:46Z' };

test('BRO-9749: the Monday owner emails start on Monday morning although GitHub is hours late', () => {
  const due = lateSweep(MONDAY, LAST);
  assert.deepEqual(due.map((d) => d.workflow).sort(), [...OWNER_EMAIL_FILES].sort());
  assert.ok(due.every((d) => d.late), 'due by lateness: each is far inside its paging band');
  // Not before each one's own allowance is up: at 11:30 finance (11:17) is only 13 minutes late.
  assert.deepEqual(lateSweep(Date.parse('2026-12-28T11:30:00Z'), LAST).map((d) => d.workflow).sort(), ['analyze-traffic-sources.yml', 'ceo-dashboard.yml']);
  assert.deepEqual(lateSweep(Date.parse('2026-12-28T09:55:00Z'), LAST), []);
});

test('BRO-9749: one replacement per day; the backup cron and the next days never ask for another', () => {
  const ran = { ...LAST, 'ceo-dashboard.yml': '2026-12-28T11:30:00Z', 'finance-ingest.yml': '2026-12-28T12:20:00Z', 'analyze-traffic-sources.yml': '2026-12-28T10:35:00Z' };
  for (const at of ['2026-12-28T12:30:00Z', '2026-12-28T17:00:00Z', '2026-12-29T10:00:00Z']) assert.deepEqual(lateSweep(Date.parse(at), ran), [], at);
  // Saturday: the weekly one is still settled, the daily ones are due again.
  assert.deepEqual(lateSweep(Date.parse('2027-01-02T12:20:00Z'), ran).map((d) => d.workflow).sort(), ['ceo-dashboard.yml', 'finance-ingest.yml']);
});

test('BRO-9749: a failed run query is never late, and one bad line does not stop the sweep', () => {
  const bad = `# redispatch-when-late: 61x 10 * * * by 1h\n${DISPATCHABLE}`;
  const good = `# redispatch-when-late: 23 8 * * * by 1h\n${DISPATCHABLE}`;
  const r = decideRedispatches({
    entries: [entry('bad.yml', 36), entry('unknown.yml', 36), entry('good.yml', 36)], now: NOW,
    lastRuns: { 'bad.yml': { lastCreatedAt: hoursAgo(5) }, 'unknown.yml': { error: true }, 'good.yml': { lastCreatedAt: hoursAgo(5) } },
    workflowYaml: { 'bad.yml': bad, 'unknown.yml': good, 'good.yml': good },
  });
  assert.deepEqual(r.dispatch.map((d) => d.workflow), ['good.yml']);
  assert.match(r.skipped.find((s) => s.workflow === 'bad.yml').reason, /bad redispatch-when-late line/);
});

test('BRO-9749: every redispatch-when-late line parses and names one of the file\'s own crons', () => {
  const dir = path.join(ROOT, '.github/workflows');
  let seen = 0;
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.yml'))) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    if (!/^\s*#\s*redispatch-when-late:/m.test(text)) continue;
    seen++;
    const rule = lateRule(text);
    assert.ok(rule, `${f}: the line does not parse`);
    assert.ok(extractCrons(text).includes(rule.cron), `${f}: "${rule.cron}" is not one of its crons`);
    assert.ok(acceptsRedispatch(text), `${f}: needs the redispatched input`);
  }
  assert.ok(seen >= 3);
});

test('BRO-9749: a weekly cron that fired on time last week is not a dead schedule', () => {
  const now = Date.parse('2026-12-28T10:35:00Z');
  assert.equal(isScheduleDead('2026-12-21T09:31:00Z', now, null, LATE_SCHEDULE_DEAD_DAYS), false);
  assert.equal(isScheduleDead('2026-12-14T09:31:00Z', now, null, LATE_SCHEDULE_DEAD_DAYS), true);
});

test('BRO-10354: a run the first list left out stops the re-dispatch', () => {
  const run = (h, display_title) => ({ created_at: hoursAgo(h), display_title });
  assert.equal(missedRun([run(139)], hoursAgo(289)), hoursAgo(139));
  assert.equal(missedRun([], hoursAgo(289)), null, 'really missed');
  assert.equal(missedRun([run(289)], hoursAgo(289)), null, 'the run already known');
  assert.equal(missedRun([run(1, 'other job')], hoursAgo(9), 'watched job'), null, 'only the watched job counts');
  assert.equal(missedRun([run(1)], null), null);
});

test('BRO-10354: a sweep given an out-of-date run list decides on the corrected times', () => {
  // A stand-in gh: the plain list says every job last ran 40 days ago, the date-filtered one says an hour ago.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-'));
  const at = (h) => new Date(Date.now() - h * 3600000).toISOString();
  const wf = path.join(ROOT, '.github/workflows');
  const titles = fs.readdirSync(wf).filter((f) => f.endsWith('.yml')).map((f) => redispatchRunTitle(fs.readFileSync(path.join(wf, f), 'utf8')));
  const allRan = (h) => [...new Set(titles)].map((display_title) => ({ created_at: at(h), display_title }));
  const sweep = (confirmed) => {
    fs.writeFileSync(path.join(bin, 'runs.json'), JSON.stringify({ workflow_runs: confirmed }));
    fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/bash\ncase "$2" in *created=*) cat '${bin}/runs.json';; */runs*) echo '{"workflow_runs":[{"created_at":"${at(960)}"}]}';; *) echo '{"workflows":[]}';; esac\n`, { mode: 0o755 });
    return execFileSync(process.execPath, [path.join(ROOT, 'scripts/cron-redispatch.js'), '--dry-run', '--no-throttle'], { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}` } });
  };
  try {
    const dispatched = (out) => out.split('\n').filter((l) => l.startsWith('- would dispatch:'));
    const really = sweep([]);
    assert.equal(dispatched(really).length, DEFAULT_MAX_PER_SWEEP, 'really missed: still replaced');
    const fresh = sweep(allRan(0.01));
    assert.deepEqual(dispatched(fresh), []);
    assert.match(fresh, /run list out of date for/);
    assert.match(fresh, /Nothing overdue/);
    assert.doesNotMatch(fresh, /over per-sweep cap/, 'false alarms leave the cap free');
    // The newer run is itself 30 days old: still overdue, on the corrected time.
    const old = dispatched(sweep(allRan(720)));
    assert.equal(old.length, DEFAULT_MAX_PER_SWEEP);
    assert.ok(old.every((l) => !/960h/.test(l)), old.join('\n'));
  } finally { fs.rmSync(bin, { recursive: true, force: true }); }
});
