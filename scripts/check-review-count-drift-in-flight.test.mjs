// timebomb-audit-exempt: the script under test runs as a real child process with an unshifted clock (same class as check-review-count-drift-baseline.test.mjs)
// BRO-10087: on 2026-12-27 the daily check failed on three reviews saved 15:19 to 15:36 UTC, because the
// reviews.json it read (written 15:40) came from a rebuild that had started before them. The next rebuild
// published all three. A file is only "hidden" once a rebuild had time to see it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-review-count-drift.js');
const require = createRequire(import.meta.url);
process.on('exit', require('./lib/shows-json-fixture.js').useShowsFixture([])); // helpers of the script read shows.json too
const { isAwaitingFirstRebuild, readyAtOf } = require('./check-review-count-drift.js');
const HOUR = 3600000;
const NOW = Date.parse('2026-12-27T17:00:00Z');
const REVIEW = {
  outletId: 'nytimes', criticName: 'Ben Brantley', humanReviewScore: 80,
  fullText: 'A glowing review of the production.', publishDate: '2020-02-12T12:00:00-04:00', url: 'https://nytimes.com/old-review',
};

function runStrict(files, ...args) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-inflight-'));
  const dir = path.join(root, 'review-texts', 'old-show-2020');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, data] of files) fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  fs.writeFileSync(path.join(root, 'shows.json'), JSON.stringify({ shows: [{ id: 'old-show-2020', previewsStartDate: '2020-02-01', openingDate: '2020-02-11', closingDate: '2020-02-21' }] }));
  fs.writeFileSync(path.join(root, 'reviews.json'), JSON.stringify({ _meta: { lastUpdated: new Date().toISOString() }, reviews: [] }));
  const auditPath = path.join(root, 'audit.json');
  try {
    const r = spawnSync(process.execPath, [SCRIPT, `--audit-out=${auditPath}`, '--strict', ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        REVIEW_TEXTS_DIR: path.join(root, 'review-texts'),
        REVIEWS_JSON: path.join(root, 'reviews.json'),
        SHOWS_JSON: path.join(root, 'shows.json'),
        REVIEW_SUPPRESSION_BASELINE: path.join(root, 'none.json'),
      },
    });
    return { status: r.status, stderr: r.stderr, audit: JSON.parse(fs.readFileSync(auditPath, 'utf8')) };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const ago = (h) => new Date(Date.now() - h * HOUR).toISOString();

test('the three real files of 2026-12-27 were waiting for their first rebuild', () => {
  const built = '2026-12-27T15:40:37.869Z';
  for (const t of ['2026-12-27T15:19:26.878Z', '2026-12-27T15:50:22.692Z', '2026-12-27T15:50:31.603Z']) {
    assert.equal(isAwaitingFirstRebuild(t, built, NOW), true, t);
  }
  // Same day: 24 reviews saved 13:50 to 13:58 by a collection job that pushed them only at 16:30.
  assert.equal(isAwaitingFirstRebuild('2026-12-27T13:50:06.229Z', '2026-12-27T16:15:20.283Z', NOW), true);
  assert.equal(isAwaitingFirstRebuild('2026-12-27T07:00:00Z', built), false);
});

test('a missing time never excuses a file', () => {
  assert.equal(readyAtOf({ publishDate: '2020-02-12' }), null);
  assert.equal(isAwaitingFirstRebuild(null, '2026-12-27T15:40:00Z'), false);
  assert.equal(isAwaitingFirstRebuild('2026-12-27T15:40:00Z', null), false);
});

test('a time in the future never excuses a file', () => {
  const now = Date.parse('2026-12-27T16:00:00Z');
  assert.equal(isAwaitingFirstRebuild('2026-12-27T15:55:00Z', '2026-12-27T15:40:00Z', now), true);
  assert.equal(isAwaitingFirstRebuild('2027-06-01T00:00:00Z', '2026-12-27T15:40:00Z', now), false);
});

test('ready time is the later of first saved and scored; a refetch does not count', () => {
  assert.equal(readyAtOf({ firstSeenAt: '2026-12-01T00:00:00Z', llmMetadata: { scoredAt: '2026-12-02T00:00:00Z' } }), '2026-12-02T00:00:00.000Z');
  assert.equal(readyAtOf({ firstSeenAt: '2026-12-01T00:00:00Z', textFetchedAt: '2026-12-20T00:00:00Z' }), '2026-12-01T00:00:00.000Z');
  // Rescored daily for months: still the old file, so it alerts.
  assert.equal(readyAtOf({ firstSeenAt: '2026-10-01T00:00:00Z', llmMetadata: { scoredAt: '2026-12-27T04:30:00Z' } }), '2026-10-01T00:00:00.000Z');
  assert.equal(readyAtOf({ llmMetadata: { scoredAt: '2026-12-27T04:30:00Z' } }), null);
});

test('the per-show broadcast gate still counts a review saved minutes ago', () => {
  const r = runStrict([['nytimes--ben-brantley.json', { ...REVIEW, firstSeenAt: ago(0.3) }]], '--show=old-show-2020', '--single-show-delta=0');
  assert.equal(r.status, 2, r.stderr);
});

test('strict run: a review saved minutes ago passes, the same review saved yesterday fails', () => {
  const fresh = runStrict([['nytimes--ben-brantley.json', { ...REVIEW, firstSeenAt: ago(0.3) }]]);
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.equal(fresh.audit.summary.awaitingFirstRebuild, 1);
  const old = runStrict([['nytimes--ben-brantley.json', { ...REVIEW, firstSeenAt: ago(24) }]]);
  assert.equal(old.status, 2, old.stderr);
});

test('a new arrival does not excuse an older hidden review of the same show', () => {
  const r = runStrict([
    ['nytimes--ben-brantley.json', { ...REVIEW, firstSeenAt: ago(24) }],
    ['variety--jane-doe.json', { ...REVIEW, outletId: 'variety', criticName: 'Jane Doe', url: 'https://variety.com/x', firstSeenAt: ago(0.3) }],
  ]);
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(r.audit.newOffenders[0].newFiles, ['nytimes--ben-brantley.json']);
});

test('strict run: a missing or future save time still fails', () => {
  for (const extra of [{}, { firstSeenAt: ago(-72) }, { firstSeenAt: 'not a date' }]) {
    const r = runStrict([['nytimes--ben-brantley.json', { ...REVIEW, ...extra }]]);
    assert.equal(r.status, 2, JSON.stringify(extra));
    assert.equal(r.audit.summary.awaitingFirstRebuild, 0);
  }
});
