// BRO-9312: new reviews kept arriving with no publishDate because the daily backfill only rechecked dates
// already set. Guard: the scheduled run must also sweep undated reviews of recent shows, and the
// --opened-year filter must pick shows by opening year.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { parseOpenedYears, showOpenedIn, freeAttemptFresh, attemptBlocksSweep, flaggedOut, READER_SINCE } = require('../../scripts/lib/backfill-opened-year.js');

test('parseOpenedYears accepts years and rejects junk', () => {
  assert.deepEqual([...parseOpenedYears('2026')], ['2026']);
  assert.deepEqual([...parseOpenedYears('2025, 2026')], ['2025', '2026']);
  assert.equal(parseOpenedYears(''), null);
  assert.equal(parseOpenedYears('26'), null);
  assert.equal(parseOpenedYears('2026,abc'), null);
});

test('showOpenedIn matches by openingDate year', () => {
  const years = parseOpenedYears('2026');
  assert.equal(showOpenedIn({ openingDate: '2026-03-25' }, years), true);
  assert.equal(showOpenedIn({ openingDate: '2025-12-01' }, years), false);
  assert.equal(showOpenedIn({}, years), false);
  assert.equal(showOpenedIn(undefined, years), false);
  assert.equal(showOpenedIn({ openingDate: '2019-01-01' }, null), true);
});

test('the scheduled backfill sweeps undated reviews of recent shows (free only)', () => {
  const wf = readFileSync('.github/workflows/backfill-review-dates.yml', 'utf8');
  const m = wf.match(/- name: Date undated reviews on recent shows \(schedule\)[\s\S]*?(?=\n      - name:|\n      # )/);
  assert.ok(m, 'undated sweep step missing from backfill-review-dates.yml');
  assert.match(m[0], /github\.event_name == 'schedule'/);
  assert.match(m[0], /backfill-review-dates\.js[^\n]*--free-only[^\n]*--opened-year=/);
  assert.doesNotMatch(m[0], /--recheck-dates/);
});

  const src = readFileSync('scripts/backfill-review-dates.js', 'utf8');
test('undated mode marks unreachable files so the sweep moves on', () => {
  assert.match(src, /\(recheckDates \|\| freeOnly\)\) markAttempted\(filePath, freeOnly \? 'no-free-source'/);
  // a free-only failure must not set the marker that paid runs honour
  assert.match(src, /if \(freeOnly\) \{[\s\S]*?dateBackfillFreeAttempted[\s\S]*?return;/);
  assert.doesNotMatch(src, /recheckDates && !dryRun\) markAttempted/);
});

test('the sweep step carries cookie secrets but no paid scraper keys', () => {
  const wf = readFileSync('.github/workflows/backfill-review-dates.yml', 'utf8');
  const m = wf.match(/- name: Date undated reviews on recent shows \(schedule\)[\s\S]*?(?=\n      - name:|\n      # )/);
  assert.match(m[0], /COOKIES_BUNDLE_1:/);
  assert.doesNotMatch(m[0], /SCRAPINGBEE|SCRAPINGDOG|BRIGHTDATA/);
});

test('a free-only failure expires after 30 days and is ignored without a date', () => {
  const now = Date.parse('2026-12-15T00:00:00Z');
  assert.equal(freeAttemptFresh('2026-12-01T00:00:00Z', now, '2026-11-01T00:00:00Z'), true);
  assert.equal(freeAttemptFresh('2026-10-01T00:00:00Z', now), false);
  assert.equal(freeAttemptFresh(undefined, now), false);
  assert.equal(freeAttemptFresh('garbage', now), false);
});

test('the sweep step is bounded so both sweeps fit the job timeout and a failed triage blocks the push', () => {
  const wf = readFileSync('.github/workflows/backfill-review-dates.yml', 'utf8');
  const m = wf.match(/- name: Date undated reviews on recent shows \(schedule\)[\s\S]*?(?=\n      - name:|\n      # )/);
  assert.match(m[0], /--limit=15 /);
  assert.doesNotMatch(m[0], /continue-on-error/);
  assert.match(wf, /timeout-minutes: 105/);
});

test('an attempt made before the readers learned a new page shape is tried again', () => {
  const now = Date.parse('2026-12-20T00:00:00Z');
  const opts = { freeOnly: true, now, readerSince: '2026-12-15T00:00:00Z' };
  assert.equal(attemptBlocksSweep({ dateBackfillFreeAttempted: '2026-12-10T00:00:00Z' }, opts), false);
  assert.equal(attemptBlocksSweep({ dateBackfillFreeAttempted: '2026-12-16T00:00:00Z' }, opts), true);
  assert.ok(Date.parse(READER_SINCE) <= Date.now(), 'READER_SINCE in the future would retry every page every day');
});

test('a free-only failure on the old paid marker does not block the free run for good', () => {
  const now = Date.parse('2026-12-20T00:00:00Z');
  const readerSince = '2026-01-01T00:00:00Z';
  const legacy = { dateBackfillAttempted: '2026-08-19T17:25:01Z', dateBackfillAttemptReason: 'no-free-source' };
  assert.equal(attemptBlocksSweep(legacy, { freeOnly: true, now, readerSince }), false);
  assert.equal(attemptBlocksSweep(legacy, { freeOnly: false, now, readerSince }), true);
  assert.equal(attemptBlocksSweep({ ...legacy, dateBackfillFreeAttempted: '2026-12-16T00:00:00Z' }, { freeOnly: true, now, readerSince }), true);
  // A real paid failure still blocks; only a free run re-reads a page an older reader found no date on.
  const paid = { dateBackfillAttempted: '2026-11-09T00:00:00Z', dateBackfillAttemptReason: 'no-date-in-html' };
  assert.equal(attemptBlocksSweep(paid, { freeOnly: false, now, readerSince: '2026-12-01T00:00:00Z' }), true);
  assert.equal(attemptBlocksSweep(paid, { freeOnly: true, now, readerSince: '2026-12-01T00:00:00Z' }), false);
  assert.equal(attemptBlocksSweep(paid, { freeOnly: true, now, readerSince }), true);
  assert.equal(attemptBlocksSweep({ ...paid, dateBackfillAttemptReason: 'page-date-implausible' }, { freeOnly: true, now, readerSince: '2026-12-01T00:00:00Z' }), true);
});

test('a flag a person overruled does not keep a live review undated', () => {
  assert.equal(flaggedOut({ wrongProduction: true }), true);
  assert.equal(flaggedOut({ wrongProduction: true, wrongProductionOverride: true }), false);
  assert.equal(flaggedOut({ wrongProduction: true, wrongProductionManualClear: true }), false);
  assert.equal(flaggedOut({ wrongShow: true, wrongProductionOverride: true }), true);
  assert.equal(flaggedOut({ wrongShow: true, wrongShowManualClear: true }), false);
  assert.equal(flaggedOut({}), false);
});
