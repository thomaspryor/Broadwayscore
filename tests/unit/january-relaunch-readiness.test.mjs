// LIVE-DATA-LANE: reads data/fantasy-league.json (live league data) to check January relaunch readiness. Runs in check-corpus-drift.yml, not test.yml blocking batch (BRO-8107).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const season = require('../../src/config/fantasy-season.json');
const league = require('../../data/fantasy-league.json');
const { fantasyJobWindow } = require('../../scripts/lib/fantasy-helpers.js');

test('the audit records blockers, mitigations and dated launch checks', () => {
  const plan = readFileSync(new URL('../../BRO-9358-fantasy-january-readiness.md', import.meta.url), 'utf8');
  for (const phrase of ['not ready to launch', 'roster privacy', 'six October', 'rollback', 'Jan 12-14', 'Jan 15', 'Feb 14-15']) {
    assert.ok(plan.includes(phrase), `readiness plan must cover ${phrase}`);
  }
});

test('generated league dates match the season source', () => {
  for (const key of ['season', 'draftOpens', 'draftDeadline', 'scoringStart', 'scoringEnd', 'earlyBirdCutoff']) {
    assert.equal(league._meta[key], season[key], `regenerate fantasy league after changing ${key}`);
  }
});

test('the latest roster privacy migration uses the configured deadline', () => {
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  const names = readdirSync(dir).filter(name => /fantasy.*hide_rosters|hide_rosters.*fantasy/.test(name)).sort();
  assert.ok(names.length, 'missing roster privacy migration');
  const sql = readFileSync(new URL(names.at(-1), dir), 'utf8');
  const stamps = [...sql.matchAll(/timestamptz '([^']+)'/g)].map(match => match[1]);
  assert.ok(stamps.length >= 6, 'both functions must protect picks, prices and cost');
  for (const stamp of stamps) assert.equal(Date.parse(stamp), Date.parse(season.draftDeadline));
});

test('the actual pipeline window covers launch and ends after the season', () => {
  const window = fantasyJobWindow(season.draftOpens);
  assert.equal(window.run, true);
  assert.equal(fantasyJobWindow(window.start).run, true);
  assert.equal(fantasyJobWindow(window.end).run, true);
  assert.equal(fantasyJobWindow('2100-01-01').run, false);
});
