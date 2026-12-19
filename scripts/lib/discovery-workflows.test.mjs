// BRO-7934 class guard: a scheduled workflow that looks like discovery must be registered for
// yield + fire-rate watching (DISCOVERY_WORKFLOWS) or explicitly excused (NOT_DISCOVERY).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { DISCOVERY_WORKFLOWS, NOT_DISCOVERY, DISCOVERY_NAME_RE, armIdForWorkflow } = require('./discovery-workflows.js');
const { ARMS_BY_ID } = require('./arm-registry.js');
const { extractCrons } = require('./cron-coverage.js');
const WF_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.github', 'workflows');
const scheduled = fs.readdirSync(WF_DIR).filter((f) => f.endsWith('.yml') && extractCrons(fs.readFileSync(path.join(WF_DIR, f), 'utf8')).length > 0);

test('every scheduled workflow whose name looks like discovery is registered or excused', () => {
  const unclassified = scheduled.filter((f) => DISCOVERY_NAME_RE.test(f) && !DISCOVERY_WORKFLOWS.includes(f) && !(f in NOT_DISCOVERY));
  assert.deepEqual(unclassified, [], `add to DISCOVERY_WORKFLOWS (scripts/lib/discovery-workflows.js) or NOT_DISCOVERY with a reason: ${unclassified.join(', ')}`);
});

test('every discovery workflow exists, is scheduled, and has a yield arm', () => {
  for (const f of DISCOVERY_WORKFLOWS) {
    assert.ok(scheduled.includes(f), `${f} is not a scheduled workflow: remove it from DISCOVERY_WORKFLOWS`);
    assert.ok(ARMS_BY_ID.has(armIdForWorkflow(f)), `${f} has no arm in arm-registry`);
  }
  assert.equal(new Set(DISCOVERY_WORKFLOWS).size, DISCOVERY_WORKFLOWS.length, 'duplicate entries');
});

test('NOT_DISCOVERY has a reason on every entry, no overlap, no stale files', () => {
  for (const [f, why] of Object.entries(NOT_DISCOVERY)) {
    assert.ok(String(why).length > 3, `${f} needs a reason`);
    assert.ok(!DISCOVERY_WORKFLOWS.includes(f), `${f} is in both lists`);
    assert.ok(scheduled.includes(f), `${f} is not a scheduled workflow: drop it from NOT_DISCOVERY`);
  }
});

test('the registry covers more than the original 7 workflows, including the 4% completeness check', () => {
  assert.ok(DISCOVERY_WORKFLOWS.includes('opening-night-completeness-check.yml'));
  assert.ok(DISCOVERY_WORKFLOWS.includes('audit-reverse-discovery.yml'));
  assert.ok(DISCOVERY_WORKFLOWS.includes('enrich-reviews.yml'));
  assert.ok(DISCOVERY_WORKFLOWS.length >= 30);
});

// BRO-9507/9508 class guard: GitHub drops some runs of this repo's daily schedules (poll-loureviews and
// promote-we-aggregator fired 9 of 14, 2026-12-04..18). A discovery workflow judged on its literal cron by
// check-cron-fire-rate.js then files "running 71% of the time it should" with nothing replacing the lost
// runs. The fix is cron-redispatch: a `redispatched` workflow_dispatch input + a CRITICAL_CRONS entry.
// Only the workflows below may stay on the literal cron, each with the reason it has not been opted in.
const LITERAL_CRON_OK = {
  'opening-night-stage-alert.yml': 'landed 14 of 14 (2026-12-04..18); opening-night-checklist.yml (redispatched, 3h) covers the window',
  'refresh-show-score-opening-night.yml': 'landed 14 of 14 (2026-12-04..18); in CRITICAL_CRONS at 50h',
  'collect-outlet-reviews.yml': 'landed 12 of 16 (2026-12-04..18), at the 0.75 floor; the weekly Monday sweep re-collects',
  'collect-we-ob-reviews.yml': 'landed 14 of 14 (2026-12-04..18); in CRITICAL_CRONS at 50h',
  'outlet-listing-poller.yml': 'landed 14 of 14 (2026-12-04..18); outlet-listing-poller-window.yml (redispatched, 1h) covers opening windows',
};

test('discovery workflows judged on their literal cron are redispatch-covered or explicitly excused', () => {
  const { judgeBasis, criticalEntries, MIN_JUDGED_FIRES } = require('../check-cron-fire-rate.js');
  const { expectedFireTimes } = require('./cron-fire-rate.js');
  const { acceptsRedispatch } = require('./re-dispatcher.js');
  const entries = criticalEntries();
  const to = Date.parse('2026-12-18T00:00:00Z');
  const from = to - 14 * 86400000;
  const literal = [];
  for (const f of DISCOVERY_WORKFLOWS) {
    const yml = fs.readFileSync(path.join(WF_DIR, f), 'utf8');
    const cronExpected = expectedFireTimes(extractCrons(yml), from, to).length;
    const entry = entries.find((e) => e.workflow === f);
    const basis = judgeBasis({ cronExpected, days: 14, entry, yml, minRatio: 0.75 });
    if (basis.basis === 'cron' && basis.expected >= MIN_JUDGED_FIRES) literal.push(f);
    if (acceptsRedispatch(yml)) assert.ok(entry, `${f} declares \`redispatched\` but has no CRITICAL_CRONS entry, so cron-redispatch never sees it`);
  }
  const unexcused = literal.filter((f) => !(f in LITERAL_CRON_OK));
  assert.deepEqual(unexcused, [], `opt into cron-redispatch (a \`redispatched\` input with "# redispatch-after-hours: 32" and a check-cron-health.yml CRITICAL_CRONS entry, see poll-loureviews.yml) or add to LITERAL_CRON_OK with a reason: ${unexcused.join(', ')}`);
  const stale = Object.keys(LITERAL_CRON_OK).filter((f) => !literal.includes(f));
  assert.deepEqual(stale, [], `no longer judged on the literal cron, drop from LITERAL_CRON_OK: ${stale.join(', ')}`);
});

test('BRO-9507/9508: the dropped daily discovery crons are redispatch-covered', () => {
  const { acceptsRedispatch, redispatchBandHours, parseCriticalCronEntries } = require('./re-dispatcher.js');
  const entries = parseCriticalCronEntries(fs.readFileSync(path.join(WF_DIR, 'check-cron-health.yml'), 'utf8'));
  const { ALWAYS_FREEZABLE_CRITICAL } = require('./automation-freeze.js');
  for (const f of ['poll-loureviews.yml', 'promote-we-aggregator.yml', 'collect-talkinbroadway-index.yml',
    'discover-tour-stop-reviews.yml', 'historical-backfill.yml', 'scrape-new-aggregators.yml']) {
    const yml = fs.readFileSync(path.join(WF_DIR, f), 'utf8');
    const entry = entries.find((e) => e.workflow === f);
    assert.ok(entry, `${f} missing from CRITICAL_CRONS`);
    assert.ok(acceptsRedispatch(yml), `${f} lacks the redispatched input`);
    // 32h: GitHub starts these daily crons up to ~30h apart without dropping one; 26h would duplicate late runs.
    assert.equal(redispatchBandHours(yml, entry.maxHours), 32, `${f} should redispatch after 32h`);
    // Every freeze paused these before they were critical; keep their spend off a press night.
    assert.ok(ALWAYS_FREEZABLE_CRITICAL.has(f), `${f} must stay freezable (ALWAYS_FREEZABLE_CRITICAL)`);
  }
});

// BRO-9539 class guard: a job that runs scripts/rebuild-all-reviews.js took 11-12 min by 2026-12-13 and the
// 15-min job cap cancelled scrape-new-aggregators' rebuild job 4 of 5 runs. Keep every such job at >=30 min.
test('BRO-9539: jobs running rebuild-all-reviews.js have a >=30 min job timeout', () => {
  const bad = [];
  for (const f of fs.readdirSync(WF_DIR).filter((x) => x.endsWith('.yml'))) {
    let job = null; let to = null;
    for (const l of fs.readFileSync(path.join(WF_DIR, f), 'utf8').split('\n')) {
      let m = l.match(/^  ([\w-]+):\s*$/);
      if (m) { job = m[1]; to = null; }
      m = l.match(/^    timeout-minutes:\s*(\d+)/);
      if (m) to = Number(m[1]);
      if (/rebuild-all-reviews\.js/.test(l) && !/^\s*#/.test(l) && to !== null && to < 30) bad.push(`${f}:${job}=${to}`);
    }
  }
  assert.deepEqual(bad, []);
});
