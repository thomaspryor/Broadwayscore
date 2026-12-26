/**
 * BRO-9339 wiring pins. The selector (poster-upgrade.test.mjs) is useless unless the daily job calls it with
 * a single-show scope, and the Critics' Take must be generated on a frequent schedule, not only on Sundays.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const audit = fs.readFileSync('.github/workflows/audit-imageless-scored-shows.yml', 'utf8');
const consensus = fs.readFileSync('.github/workflows/update-critic-consensus.yml', 'utf8');
const cli = fs.readFileSync('scripts/select-poster-upgrades.js', 'utf8');
const { dispatchImageFetch } = require('../../scripts/lib/dispatch-image-fetch.js');

test('the imageless audit workflow runs the poster re-check, advisory, with actions:write', () => {
  assert.match(audit, /actions: write/);
  const step = audit.slice(audit.indexOf('Re-check unsourced posters against TodayTix'));
  assert.match(step, /continue-on-error: true/);
  assert.match(step, /node scripts\/select-poster-upgrades\.js .*--dispatch/);
  assert.doesNotMatch(step.slice(0, step.indexOf('Explicit commit')), /force_redownload/);
});

test('the poster dispatch is one scoped fetch, never a full re-archive', () => {
  assert.match(cli, /dispatchImageFetch\(ids\)/);
  assert.doesNotMatch(cli, /force_redownload/);
  assert.equal(typeof dispatchImageFetch, 'function');
});

test('Critics Take generates every few hours, uncapped, not only on Sundays', () => {
  const crons = [...consensus.matchAll(/- cron: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(crons.includes('0 2 * * 0'), 'Sunday full pass stays');
  const frequent = crons.filter((c) => /\*\/[1-6] \* \* \*$/.test(c));
  assert.equal(frequent.length, 1, `expected one every-N-hours cron, got ${crons}`);
  // Scheduled runs are uncapped: the concurrency group's eviction note depends on it.
  assert.doesNotMatch(consensus, /github\.event\.schedule/);
  assert.match(consensus, /\[ -n "\$MAX_SHOWS" \]/);
});

test('CLI skips dispatch when a fetch run is already queued (no eviction of the self-heal dispatch)', () => {
  const src = fs.readFileSync(new URL("../../scripts/select-poster-upgrades.js", import.meta.url), 'utf8');
  assert.match(src, /status=queued/);
  assert.match(src, /hasQueuedFetch\(\)/);
});
