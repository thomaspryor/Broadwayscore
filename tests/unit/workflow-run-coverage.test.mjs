/**
 * Unit tests for findNeverRunWorkflows (task #737) — detects workflow files
 * registered on GitHub Actions with a lifetime run count of zero, filtered
 * by an age floor so brand-new workflows aren't flagged before they've had
 * a realistic chance to fire.
 *
 * Pattern: require() the real function; never copy logic into tests
 * (CLAUDE.md rule 15).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { findNeverRunWorkflows } = require('../../scripts/lib/workflow-run-coverage.js');

const NOW = '2026-08-01T00:00:00.000Z';
const DAY_MS = 24 * 60 * 60 * 1000;
const isoDaysAgo = (days) => new Date(new Date(NOW).getTime() - days * DAY_MS).toISOString();

describe('findNeverRunWorkflows', () => {
  test('flags a 0-run workflow older than minAgeDays', () => {
    const offenders = findNeverRunWorkflows({
      workflows: [{ file: 'ingest-urls.yml', createdAt: isoDaysAgo(90) }],
      runCountsByFile: {},
      now: NOW,
      minAgeDays: 30,
    });
    assert.deepStrictEqual(offenders, ['ingest-urls.yml']);
  });

  test('does NOT flag a 0-run workflow newer than minAgeDays', () => {
    const offenders = findNeverRunWorkflows({
      workflows: [{ file: 'brand-new.yml', createdAt: isoDaysAgo(5) }],
      runCountsByFile: {},
      now: NOW,
      minAgeDays: 30,
    });
    assert.deepStrictEqual(offenders, []);
  });

  test('never flags a workflow with runs, regardless of age', () => {
    const offenders = findNeverRunWorkflows({
      workflows: [{ file: 'rebuild-reviews.yml', createdAt: isoDaysAgo(400) }],
      runCountsByFile: { 'rebuild-reviews.yml': 812 },
      now: NOW,
      minAgeDays: 30,
    });
    assert.deepStrictEqual(offenders, []);
  });

  test('treats a workflow absent from runCountsByFile as zero runs', () => {
    const offenders = findNeverRunWorkflows({
      workflows: [{ file: 'btc-results-preview.yml', createdAt: isoDaysAgo(200) }],
      runCountsByFile: { 'some-other-workflow.yml': 5 },
      now: NOW,
      minAgeDays: 30,
    });
    assert.deepStrictEqual(offenders, ['btc-results-preview.yml']);
  });

  test('a 0-run workflow exactly at minAgeDays is not yet flagged (strictly older required)', () => {
    const offenders = findNeverRunWorkflows({
      workflows: [{ file: 'exactly-30.yml', createdAt: isoDaysAgo(30) }],
      runCountsByFile: {},
      now: NOW,
      minAgeDays: 30,
    });
    assert.deepStrictEqual(offenders, []);
  });

  test('defaults minAgeDays to 30 when omitted', () => {
    const offenders = findNeverRunWorkflows({
      workflows: [
        { file: 'old-enough.yml', createdAt: isoDaysAgo(45) },
        { file: 'too-new.yml', createdAt: isoDaysAgo(10) },
      ],
      runCountsByFile: {},
      now: NOW,
    });
    assert.deepStrictEqual(offenders, ['old-enough.yml']);
  });

  test('missing/unparseable createdAt is treated as infinitely old (flag if 0 runs)', () => {
    const offenders = findNeverRunWorkflows({
      workflows: [
        { file: 'no-created-at.yml' },
        { file: 'bad-created-at.yml', createdAt: 'not-a-date' },
      ],
      runCountsByFile: {},
      now: NOW,
      minAgeDays: 30,
    });
    assert.deepStrictEqual(offenders, ['no-created-at.yml', 'bad-created-at.yml']);
  });

  test('an invalid Date instance is treated the same as an unparseable string (not NaN-silenced)', () => {
    const offenders = findNeverRunWorkflows({
      workflows: [{ file: 'invalid-date-object.yml', createdAt: new Date('not-a-real-date') }],
      runCountsByFile: {},
      now: NOW,
      minAgeDays: 30,
    });
    assert.deepStrictEqual(offenders, ['invalid-date-object.yml']);
  });

  test('multiple workflows: only 0-run + old ones are returned, order preserved', () => {
    const offenders = findNeverRunWorkflows({
      workflows: [
        { file: 'a-active.yml', createdAt: isoDaysAgo(200) },
        { file: 'b-never-run-old.yml', createdAt: isoDaysAgo(60) },
        { file: 'c-never-run-new.yml', createdAt: isoDaysAgo(2) },
        { file: 'd-never-run-old.yml', createdAt: isoDaysAgo(100) },
      ],
      runCountsByFile: { 'a-active.yml': 3 },
      now: NOW,
      minAgeDays: 30,
    });
    assert.deepStrictEqual(offenders, ['b-never-run-old.yml', 'd-never-run-old.yml']);
  });

  test('empty workflows list returns empty offenders', () => {
    const offenders = findNeverRunWorkflows({ workflows: [], runCountsByFile: {}, now: NOW });
    assert.deepStrictEqual(offenders, []);
  });
});

describe('never-run-ok exemption (BRO-8728)', () => {
  const { hasNeverRunOkMarker } = require('../../scripts/lib/workflow-run-coverage.js');
  test('exemptFiles are not flagged, others still are', () => {
    const offenders = findNeverRunWorkflows({
      workflows: [
        { file: 'llm-evaluate.yml', createdAt: isoDaysAgo(90) },
        { file: 'ingest-urls.yml', createdAt: isoDaysAgo(90) },
      ],
      runCountsByFile: {},
      now: NOW,
      exemptFiles: ['llm-evaluate.yml'],
    });
    assert.deepStrictEqual(offenders, ['ingest-urls.yml']);
  });
  test('marker needs a reason', () => {
    assert.equal(hasNeverRunOkMarker('name: X\n# never-run-ok: manual tool\non:\n'), true);
    assert.equal(hasNeverRunOkMarker('name: X\n# never-run-ok:\non:\n'), false);
    assert.equal(hasNeverRunOkMarker('name: X\non:\n'), false);
    const body = 'name: X\non:\n' + 'x: 1\n'.repeat(20) + '      # never-run-ok: copied in a script\n';
    assert.equal(hasNeverRunOkMarker(body), false);
  });
  test('the four kept manual tools carry the marker', async () => {
    const fs = await import('node:fs');
    for (const f of ['llm-evaluate', 'get-gpt-plan-review', 'audit-creative-team', 'backfill-playwright-credits', 'collect-soft-paywall']) {
      assert.equal(hasNeverRunOkMarker(fs.readFileSync(`.github/workflows/${f}.yml`, 'utf8')), true, f);
    }
  });
});

// BRO-9200: GitHub prunes this repo's runs on a sliding window (oldest retained
// run 2026-03-09 on 2026-12-14). Workflows registered before that window read
// zero runs once their last run ages out, so the row named a new one every day
// (discover-historical-shows, verify-existing-reviews, cleanup-multishow-flags).
describe('run-retention horizon (BRO-9200)', () => {
  const { findRunRetentionHorizon } = require('../../scripts/lib/workflow-run-coverage.js');
  const HORIZON = '2026-03-10T00:00:00.000Z';

  test('a 0-run workflow registered before the horizon is not flagged (runs aged out)', () => {
    const offenders = findNeverRunWorkflows({
      workflows: [
        { file: 'cleanup-multishow-flags.yml', createdAt: '2026-03-08T16:03:36.000Z' },
        { file: 'new-but-never-run.yml', createdAt: '2026-06-01T00:00:00.000Z' },
      ],
      runCountsByFile: {},
      now: '2026-12-14T17:28:15.386Z',
      minAgeDays: 30,
      retentionHorizon: HORIZON,
    });
    assert.deepStrictEqual(offenders, ['new-but-never-run.yml']);
  });

  test('no horizon (lookup failed) keeps the old flag-it behavior', () => {
    const offenders = findNeverRunWorkflows({
      workflows: [{ file: 'cleanup-multishow-flags.yml', createdAt: '2026-03-08T16:03:36.000Z' }],
      runCountsByFile: {},
      now: '2026-12-14T17:28:15.386Z',
      retentionHorizon: null,
    });
    assert.deepStrictEqual(offenders, ['cleanup-multishow-flags.yml']);
  });

  test('missing createdAt is still flagged even with a horizon', () => {
    const offenders = findNeverRunWorkflows({
      workflows: [{ file: 'mystery.yml' }],
      runCountsByFile: {},
      now: NOW,
      retentionHorizon: HORIZON,
    });
    assert.deepStrictEqual(offenders, ['mystery.yml']);
  });

  test('binary search lands on the day after the oldest retained run', async () => {
    const oldestRunMs = Date.parse('2026-03-09T21:26:11Z');
    const asked = [];
    const horizon = await findRunRetentionHorizon({
      earliest: '2025-11-01T10:00:00Z',
      now: '2026-12-14T17:00:00Z',
      hasRunsBefore: async (isoDay) => { asked.push(isoDay); return Date.parse(isoDay) > oldestRunMs; },
    });
    assert.equal(new Date(horizon).toISOString(), HORIZON);
    assert.ok(asked.length <= 12, `too many API calls: ${asked.length}`);
  });

  test('runs older than every workflow: horizon is the earliest day, nothing skipped', async () => {
    const horizon = await findRunRetentionHorizon({
      earliest: '2026-01-25T23:35:23Z',
      now: '2026-12-14T17:00:00Z',
      hasRunsBefore: async () => true,
    });
    assert.equal(new Date(horizon).toISOString(), '2026-01-25T00:00:00.000Z');
    const offenders = findNeverRunWorkflows({
      workflows: [{ file: 'discover-historical-shows.yml', createdAt: '2026-01-25T23:35:23Z' }],
      runCountsByFile: {}, now: '2026-12-14T17:00:00Z', retentionHorizon: horizon,
    });
    assert.deepStrictEqual(offenders, ['discover-historical-shows.yml']);
  });

  test('no runs at all returns null', async () => {
    const horizon = await findRunRetentionHorizon({
      earliest: '2026-01-01', now: '2026-12-14', hasRunsBefore: async () => false,
    });
    assert.equal(horizon, null);
  });
});
