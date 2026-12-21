import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { buildNewsletterPreSendReport } = require('./lib/newsletter-retry-hard-fail.js');
const { missingImageViolations } = require('./lib/newsletter-preflight.js');
const root = path.resolve(import.meta.dirname, '..');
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

test('real pre-send producer writes structured failures, retains the hard stop, and clears stale requests', (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'newsletter-image-retry-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const html = '<html><body>{{{RESEND_UNSUBSCRIBE_URL}}}<!-- BODY_SECTIONS_START -->Cirque Alice</body></html>';
  const htmlPath = path.join(outDir, `A-${meta.weekStart}.html`);
  const metaPath = path.join(outDir, `A-${meta.weekStart}.meta.json`);
  const reportPath = path.join(outDir, `A-${meta.weekStart}.pre-send.json`);
  fs.writeFileSync(htmlPath, html);
  fs.writeFileSync(metaPath, JSON.stringify({ ...meta, subject: 'Weekly roundup' }));
  const run = () => spawnSync(process.execPath, ['scripts/newsletter/pre-send-check.mjs', meta.weekStart], {
    cwd: root, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, NEWSLETTER_OUT_DIR: outDir, NEWSLETTER_EDITION: 'west-end', NEWSLETTER_SKIP_IMAGE_FETCH: '1' },
  });
  const failed = run();
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /NO show image/);
  assert.equal(fs.readFileSync(htmlPath, 'utf8'), html);
  assert.deepEqual(JSON.parse(fs.readFileSync(reportPath)).missingImageShowIds, [opening.id]);
  // Successful and unrelated-failure reruns must overwrite any previous request.
  fs.writeFileSync(metaPath, JSON.stringify({ ...meta, openingShows: [], subject: 'Weekly roundup' }));
  fs.writeFileSync(reportPath, JSON.stringify({ imageRetry: { stale: true } }));
  const passed = run();
  assert.equal(passed.status, 0, passed.stderr);
  const cleared = JSON.parse(fs.readFileSync(reportPath));
  assert.equal(cleared.hardFailureCount, 0);
  assert.deepEqual(cleared.missingImageShowIds, []);
  assert.equal(cleared.imageRetry, null);
  fs.writeFileSync(htmlPath, '<html><body><!-- BODY_SECTIONS_START -->Hello</body></html>');
  assert.equal(run().status, 1);
  assert.equal(JSON.parse(fs.readFileSync(reportPath)).imageRetry, null);
  fs.writeFileSync(reportPath, JSON.stringify({ imageRetry: { stale: true } }));
  fs.rmSync(metaPath);
  assert.equal(run().status, 1);
  assert.equal(fs.existsSync(reportPath), false, 'an early failure must clear the old request too');
});
