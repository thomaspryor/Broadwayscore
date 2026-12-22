import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildNewsletterPreSendReport } = require('./lib/newsletter-retry-hard-fail.js');
const { missingImageViolations } = require('./lib/newsletter-preflight.js');
const opening = { id: 'cirque-alice-west-end-2026', title: 'Cirque Alice', image: null };
const meta = { weekStart: '2026-12-14', edition: 'west-end', openingShows: [opening], sections: [] };
const now = '2026-12-20T17:10:00Z';

function report(overrides = {}) {
  return buildNewsletterPreSendReport({
    meta, weekStart: meta.weekStart, expectedEdition: 'west-end',
    hardFailures: missingImageViolations(meta.openingShows), now, ...overrides,
  });
}

test('featured missing image produces a conditional recovery request for the same issue and edition', () => {
  const result = report();
  assert.deepEqual(result.missingImageShowIds, [opening.id]);
  assert.equal(result.hardFailureCount, 1);
  assert.equal(result.imageRetry.requiresLiveDraftStatus, 'draft');
  assert.equal(result.imageRetry.retryAt, '2026-12-20T18:10:00.000Z');
  assert.equal(result.imageRetry.stopBefore, '2026-12-21T04:00:00.000Z');
  assert.equal(result.imageRetry.intervalMinutes, 60);
  assert.deepEqual(result.imageRetry.imageFetch, {
    workflow: 'fetch-all-image-formats.yml', ref: 'main',
    inputs: { show_id: opening.id, only_missing: 'true' },
  });
  assert.deepEqual(result.imageRetry.refresh, {
    workflow: 'newsletter-draft-refresh.yml', ref: 'main',
    inputs: { weekStart: '2026-12-14', edition: 'west-end' },
  });
});

test('only missing featured images qualify, deduplicated without parsing failure messages or URLs', () => {
  const openingShows = [opening, opening, { id: 'healthy', title: 'Healthy', image: '/poster.webp' }, null];
  const result = report({ meta: { ...meta, openingShows } });
  assert.deepEqual(result.missingImageShowIds, [opening.id]);
  assert.equal(result.imageRetry.imageFetch.inputs.show_id, opening.id);
  assert.equal(report({ meta: { ...meta, openingShows: [] }, hardFailures: ['Unsubscribe missing'] }).imageRetry, null);
  assert.equal(report({ meta: { ...meta, openingShows: undefined } }).imageRetry, null);
  assert.equal(report({ hardFailures: [] }).imageRetry, null);
});

test('both editions retain their identity and multiple missing images use one bounded fetch', () => {
  const other = { id: 'another-show', title: 'Another Show', image: '' };
  const result = report({ meta: { ...meta, edition: 'broadway', openingShows: [opening, other] }, expectedEdition: 'broadway' });
  assert.equal(result.imageRetry.refresh.inputs.edition, 'broadway');
  assert.equal(result.imageRetry.imageFetch.inputs.show_id, `${opening.id},${other.id}`);
});

test('no retry can reach or cross Sunday 23:00 New York time', () => {
  assert.equal(report({ now: '2026-12-21T02:59:59Z' }).imageRetry.retryAt, '2026-12-21T03:59:59.000Z');
  for (const time of ['2026-12-21T03:00:00Z', '2026-12-21T03:30:00Z', '2026-12-21T04:00:00Z', '2026-12-21T05:00:00Z']) {
    assert.equal(report({ now: time }).imageRetry, null, time);
  }
});

test('the Sunday and deadline checks use New York time through DST changes', () => {
  for (const [weekStart, time, deadline] of [
    ['2026-07-20', '2026-07-26T16:00:00Z', '2026-07-27T03:00:00.000Z'],
    ['2026-03-02', '2026-03-08T16:00:00Z', '2026-03-09T03:00:00.000Z'],
    ['2026-03-02', '2026-03-08T05:00:00Z', '2026-03-09T03:00:00.000Z'],
    ['2026-10-26', '2026-11-01T17:00:00Z', '2026-11-02T04:00:00.000Z'],
    ['2026-10-26', '2026-11-01T04:00:00Z', '2026-11-02T04:00:00.000Z'],
  ]) {
    assert.equal(report({ meta: { ...meta, weekStart }, weekStart, now: time }).imageRetry.stopBefore, deadline);
  }
  // UTC Sunday is still Saturday in New York.
  assert.equal(report({ now: '2026-12-20T04:59:59Z' }).imageRetry, null);
  assert.ok(report({ now: '2026-12-20T05:00:00Z' }).imageRetry);
});

test('repeated hourly failure reports keep one deadline and eventually stop', () => {
  let time = Date.parse(now);
  let requests = 0;
  for (;;) {
    const retry = report({ now: new Date(time) }).imageRetry;
    if (!retry) break;
    assert.equal(retry.stopBefore, '2026-12-21T04:00:00.000Z');
    assert.equal(Date.parse(retry.retryAt) - time, 60 * 60 * 1000);
    time = Date.parse(retry.retryAt);
    requests++;
    assert.ok(requests <= 24, 'an unchanged missing image must not create an infinite retry chain');
  }
  assert.equal(requests, 10);
  assert.equal(new Date(time).toISOString(), '2026-12-21T03:10:00.000Z');
});

test('stale, mismatched or malformed issue metadata never creates a retry request', () => {
  for (const overrides of [
    { now: '2026-12-27T17:10:00Z' },
    { now: 'invalid' },
    { weekStart: '2026-12-15' },
    { weekStart: '2026-02-30' },
    { meta: { ...meta, edition: 'invalid' } },
    { expectedEdition: 'broadway' },
    { meta: { ...meta, weekStart: '2026-12-07' } },
    { meta: { ...meta, openingShows: [{ title: 'Missing ID', image: null }] } },
    { meta: { ...meta, openingShows: [{ id: 'one,two', image: null }] } },
  ]) assert.equal(report(overrides).imageRetry, null, JSON.stringify(overrides));
});


test('a missing poster plus any other hard failure never asks for a retry', () => {
  const hardFailures = [...missingImageViolations(meta.openingShows), 'Unsubscribe link missing'];
  assert.equal(report({ hardFailures }).imageRetry, null);
  assert.ok(report().imageRetry);
});
