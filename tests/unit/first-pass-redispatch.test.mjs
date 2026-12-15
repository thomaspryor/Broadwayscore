// BRO-7402: a first-pass discovery cron that GitHub drops loses the race to the sweep that grades it.
// The Good Thief (opened 2026-11-17): Front Row Center published 2026-11-18 01:26 UTC; the opening-window
// outlet poller (the first pass that reads FRC's feed) last ran 00:57 and GitHub did not start it again until
// 11:42, while the hourly audit-aggregator-gap sweep (opted into cron-redispatch at 1h) found the review at 10:27.
// Rule: every first-pass discovery cron listed here is opted into cron-redispatch with a band no longer than its
// own schedule interval, so a dropped tick is replaced. Uses the real re-dispatcher and the live workflow files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const rd = require('../../scripts/lib/re-dispatcher.js');
const ow = require('../../scripts/lib/outlet-opening-window.js');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const WF = path.join(ROOT, '.github/workflows');
const read = (f) => fs.readFileSync(path.join(WF, f), 'utf8');

// First-pass discovery crons (workflow files).
const FIRST_PASS_CRONS = ['outlet-listing-poller-window.yml'];

// BRO-8190: the interval is read from the workflow's own fastest cron, never written here. BRO-8125 added an hourly
// tick to the window poller, GitHub dropped nearly all of it (12-15: 2 scheduled runs of 32 ticks), and the 2h
// band kept reads ~2.5h apart, so the 1h-redispatched sweep found TheaterMania's Fantasma (posted 16:24 UTC,
// sweep 17:14) and Imitation of Life (15:34, sweep 16:28) first. This table said 3h and so never noticed.
function scheduleIntervalHours(yaml) {
  const crons = [...yaml.matchAll(/^\s*-\s*cron:\s*['"]([^'"]+)['"]/gm)].map((m) => m[1].trim().split(/\s+/));
  const hours = crons.map(([min, hr]) => {
    if (!/^\d+$/.test(min)) return 1; // sub-hourly minute field
    if (hr === '*') return 1;
    const step = /^\*\/(\d+)$/.exec(hr);
    if (step) return Number(step[1]);
    if (/^\d+$/.test(hr)) return 24;
    throw new Error(`unparsed cron hour field "${hr}": extend scheduleIntervalHours`);
  });
  if (!hours.length) throw new Error('no cron schedule found');
  return Math.min(...hours);
}

test('scheduleIntervalHours reads the fastest cron', () => {
  assert.equal(scheduleIntervalHours("    - cron: '17 */3 * * *'\n    - cron: '47 * * * *'\n"), 1);
  assert.equal(scheduleIntervalHours("    - cron: '17 */3 * * *'\n"), 3);
  assert.equal(scheduleIntervalHours("    - cron: '0 11 * * *'\n"), 24);
  assert.throws(() => scheduleIntervalHours("    - cron: '0 0,12 * * *'\n"), /unparsed/);
  assert.throws(() => scheduleIntervalHours('no schedule here'), /no cron/);
});

const entries = rd.parseCriticalCronEntries(read('check-cron-health.yml'));

for (const wf of FIRST_PASS_CRONS) {
  const intervalH = scheduleIntervalHours(read(wf));
  test(`${wf} is a CRITICAL_CRONS entry opted into cron-redispatch within its ${intervalH}h interval`, () => {
    const e = entries.find((x) => x.workflow === wf);
    assert.ok(e, `${wf} missing from check-cron-health.yml CRITICAL_CRONS`);
    const yaml = read(wf);
    assert.ok(rd.acceptsRedispatch(yaml), `${wf} has no redispatched input: a dropped cron tick is never replaced`);
    const band = rd.redispatchBandHours(yaml, e.maxHours);
    assert.ok(band <= intervalH, `${wf} re-dispatch band ${band}h exceeds its ${intervalH}h schedule`);
  });
}

test('The Good Thief night: the 03:30 sweep re-dispatches the window poller (last run 00:57)', () => {
  const wf = 'outlet-listing-poller-window.yml';
  const e = entries.find((x) => x.workflow === wf);
  const { dispatch, skipped } = rd.decideRedispatches({
    entries: [e],
    lastRuns: { [wf]: { lastCreatedAt: '2026-11-18T00:57:56Z' } },
    workflowYaml: { [wf]: read(wf) },
    states: { [wf]: 'active' },
    now: Date.parse('2026-11-18T03:30:00Z'),
  });
  assert.deepEqual(skipped, []);
  assert.deepEqual(dispatch.map((d) => d.workflow), [wf]);
});

test('BRO-8190 Imitation of Life: a 16:15 sweep re-dispatches the window poller (last run 15:09, TheaterMania posted 15:34)', () => {
  // Real 2026-12-10 runs: 12:51, 15:09, 17:19. The audit sweep filed the TheaterMania review at 16:28.
  const wf = 'outlet-listing-poller-window.yml';
  const e = entries.find((x) => x.workflow === wf);
  const { dispatch } = rd.decideRedispatches({
    entries: [e],
    lastRuns: { [wf]: { lastCreatedAt: '2026-12-10T15:09:42Z' } },
    workflowYaml: { [wf]: read(wf) },
    states: { [wf]: 'active' },
    now: Date.parse('2026-12-10T16:15:00Z'),
  });
  assert.deepEqual(dispatch.map((d) => d.workflow), [wf]);
});

test('a run inside the band is left alone (no extra spend)', () => {
  const wf = 'outlet-listing-poller-window.yml';
  const e = entries.find((x) => x.workflow === wf);
  const { dispatch } = rd.decideRedispatches({
    entries: [e],
    lastRuns: { [wf]: { lastCreatedAt: '2026-11-18T03:00:00Z' } },
    workflowYaml: { [wf]: read(wf) },
    now: Date.parse('2026-11-18T03:30:00Z'),
  });
  assert.deepEqual(dispatch, []);
});

// More ticks must not mean the same show collected twice at once (ship-check P1).
test('activeCollectShowIds reads show ids from queued/running collect run titles only', () => {
  const runs = [
    { displayTitle: 'Collect Review Texts \u2014 the-good-thief-off-broadway-2026', status: 'in_progress' },
    { displayTitle: 'Collect Review Texts \u2014 a-2026,b-2026', status: 'queued' },
    { displayTitle: 'Collect Review Texts \u2014 done-2026', status: 'completed' },
    { displayTitle: 'Collect Review Texts', status: 'in_progress' },
  ];
  assert.deepEqual([...ow.activeCollectShowIds(runs)].sort(), ['a-2026', 'b-2026', 'the-good-thief-off-broadway-2026']);
  assert.deepEqual([...ow.activeCollectShowIds(null)], []);
});

test('collect-review-texts.yml run title carries the show list in the form the window poller parses', () => {
  const y = read('collect-review-texts.yml');
  const m = y.match(/^run-name:\s*(.+)$/m);
  assert.ok(m, 'collect-review-texts.yml has no run-name: the window poller cannot see which show is being collected');
  assert.ok(m[1].includes("format(' \u2014 {0}', github.event.inputs.show_filter)"), m[1]);
  assert.match(read('outlet-listing-poller-window.yml'), /activeCollectShowIds/);
});
