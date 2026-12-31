// LIVE-DATA-LANE: reads data/shows.json (read by the test); data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
/**
 * BRO-462: T1/T2 silent gap on near-opening show — Anansi the Spider —
 * thestage--anna-james.json was auto-filed as a gap by the owner-alert-router.
 *
 * Root cause: the file's publishDate ("January 26th, 2023") was a leftover
 * from a since-corrected URL — the file originally pointed at a 2023 Unicorn
 * Theatre production of the same show and got auto-corrected to the real
 * 2026 Regent's Park Open Air Theatre review, but the stale publishDate
 * survived (reintroduced by a later automated re-collection pass after an
 * earlier legitimate clear). rebuild-all-reviews.js's own date guard
 * (scripts/lib/date-guard.js evaluatePreWindowInclusion, called directly —
 * not via the review-guards.js mirror) correctly excludes a review published
 * 1297 days before the show's own run. review-guards.js's explainExclusion()
 * mirror does NOT model that guard (isPrematureReviewForUnopenedShow only
 * fires pre-opening, and this show had already opened and closed) — so the
 * mirror said "includable" while the real rebuild silently dropped the file
 * forever, with no canonical predicate ever flagging the divergence.
 *
 * The fix: scripts/lib/stale-publish-date.js's isStalePublishDate(), wired
 * into scripts/ingest-review-from-url.js AFTER the existing collision check,
 * detects an existing publishDate that fails the show's date window and
 * either corrects it (a fresh date was recovered this run) or clears it (no
 * fresh date recovered) so the review falls back to its normal score signal.
 *
 * The "integration" describe block below exercises the actual wiring, not
 * just the predicate: a first version of this fix passed findExistingReview-
 * File()'s return value (an { path, filename, data } object) straight to
 * fs.readFileSync()/safeWriteReview(), which throws — silently swallowed by
 * a catch block, so the self-heal never actually ran in production despite
 * every predicate-level test passing (caught by adversarial review before
 * merge, not by the original test suite).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { isStalePublishDate } = require('./lib/stale-publish-date.js');
const { explainExclusion } = require('./lib/review-guards.js');
const { evaluatePreWindowInclusion, earliestShowDate } = require('./lib/date-guard.js');
const { parseDate } = require('./lib/date-utils.js');
const { findExistingReviewFile } = require('./lib/review-normalization.js');
const { safeWriteReview } = require('./lib/review-write-guard.js');

const SHOW = {
  id: 'anansi-the-spider-west-end-2026',
  category: 'off-west-end',
  status: 'closed',
  previewsStartDate: '2026-08-15',
  openingDate: '2026-08-18',
  closingDate: '2026-09-06',
};

// Trimmed fixture mirroring the real broadway-review-texts file's field
// values as of the 2026-09-11 investigation (fullText itself was always
// absent on this file — only aggregatorStars/originalScore ever carried a
// signal).
function buildFile(overrides = {}) {
  return {
    showId: 'anansi-the-spider-west-end-2026',
    outletId: 'thestage',
    outlet: 'The Stage',
    criticName: 'Anna James',
    url: 'https://www.thestage.co.uk/reviews/anansi-the-spider-review-picnic-lawn-regents-park-open-air-theatre-london',
    urlCorrectedFrom: 'https://www.thestage.co.uk/reviews/anansi-the-spider-review-at-unicorn-theatre-london-justin-audibert',
    publishDate: 'January 26th, 2023',
    contentTier: 'excerpt',
    contentTierReason: 'Only aggregator excerpts available',
    aggregatorStars: '5/5',
    scoreSource: 'stage-star-svg',
    originalScore: '4/5 stars',
    originalScoreNormalized: 80,
    originalScoreSource: 'stage-star-svg',
    assignedScore: 96,
    llmScore: { score: 96, confidence: 'low' },
    fetchDiscoveryAbandoned: true,
    incompleteReason: 'scraper_timeout',
    incompleteDetail: '145 timeout attempts',
    ...overrides,
  };
}

describe('BRO-462: isStalePublishDate detects the exact shape that silently gapped this file', () => {
  test('stale 2023 date on a since-closed 2026 show is flagged stale', () => {
    const file = buildFile();
    assert.equal(
      isStalePublishDate({ existingPublishDate: file.publishDate, show: SHOW }),
      true,
    );
  });

  test('no existing publishDate — nothing to clear', () => {
    assert.equal(
      isStalePublishDate({ existingPublishDate: null, show: SHOW }),
      false,
    );
  });

  test('a plausible in-window date is never flagged stale', () => {
    assert.equal(
      isStalePublishDate({ existingPublishDate: '2026-08-19', show: SHOW }),
      false,
    );
  });

  test('after the fix (publishDate cleared), the file is no longer stale', () => {
    const fixed = buildFile({ publishDate: null });
    assert.equal(
      isStalePublishDate({ existingPublishDate: fixed.publishDate, show: SHOW }),
      false,
    );
  });
});

describe('BRO-462: the review-guards.js mirror does not model the real rebuild date guard', () => {
  test('regression pin: explainExclusion() says includable even WITH the stale 2023 date', () => {
    // This is the divergence that made the gap silent: the canonical mirror
    // every other predicate delegates to never flagged this file, so no
    // audit built on explainExclusion() could have caught it either.
    const file = buildFile();
    assert.equal(explainExclusion(file, SHOW, undefined), null);
  });

  test('but the real rebuild-all-reviews.js date guard (evaluatePreWindowInclusion) excludes it', () => {
    const file = buildFile();
    const pubDate = parseDate(file.publishDate);
    const showEarliest = new Date(`${earliestShowDate(SHOW)}T00:00:00Z`);
    const verdict = evaluatePreWindowInclusion({
      pubDate,
      showEarliest,
      isFlexCategory: true, // off-west-end
      priorRuns: SHOW.priorRuns,
      tourLegs: SHOW.tourLegs,
    });
    assert.equal(verdict.exclude, true);
    assert.ok(verdict.daysBefore > 1000, `expected a large pre-window gap, got ${verdict.daysBefore} days`);
  });

  test('with publishDate cleared (the fix), the date guard no longer excludes it', () => {
    const fixed = buildFile({ publishDate: null });
    // rebuild-all-reviews.js's guard is itself gated on `data.publishDate &&
    // showDateMap[showId] && !data.allowEarlyDate` — a falsy publishDate
    // short-circuits the whole check, same as this assertion pins.
    assert.equal(!!fixed.publishDate, false);
    assert.equal(explainExclusion(fixed, SHOW, undefined), null);
  });
});

describe('BRO-462: the actual self-heal wiring (findExistingReviewFile + safeWriteReview)', () => {
  // Exercises the exact call shape scripts/ingest-review-from-url.js uses,
  // against a real temp directory — findExistingReviewFile() returns
  // { path, filename, data }, NOT a path string. A version of the wiring
  // that passed the returned object straight to fs.readFileSync() would
  // throw (silently swallowed by a catch), and every test above would still
  // pass since none of them touch the real function.
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-462-'));
    fs.writeFileSync(
      path.join(dir, 'thestage--anna-james.json'),
      JSON.stringify(buildFile()),
    );
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('findExistingReviewFile resolves the file by outlet+critic and exposes a real fs path', () => {
    const existing = findExistingReviewFile(
      dir, 'thestage', 'Anna James',
      'https://www.thestage.co.uk/reviews/anansi-the-spider-review-picnic-lawn-regents-park-open-air-theatre-london',
    );
    assert.ok(existing, 'should find the existing file');
    assert.equal(existing.filename, 'thestage--anna-james.json');
    assert.equal(typeof existing.path, 'string');
    assert.ok(fs.existsSync(existing.path), 'existing.path must be a real, readable file path');
    assert.equal(existing.data.publishDate, 'January 26th, 2023');
  });

  test('clearing via safeWriteReview(existing.path, ...) — the exact call the ingest script makes — actually lands on disk', () => {
    const existing = findExistingReviewFile(
      dir, 'thestage', 'Anna James',
      'https://www.thestage.co.uk/reviews/anansi-the-spider-review-picnic-lawn-regents-park-open-air-theatre-london',
    );
    assert.ok(
      isStalePublishDate({ existingPublishDate: existing.data.publishDate, show: SHOW }),
      'sanity: the fixture date must still be stale before the write',
    );
    const updated = {
      ...existing.data,
      publishDate: null,
      previousPublishDate: existing.data.publishDate,
      stalePublishDateClearedAt: new Date().toISOString(),
      stalePublishDateClearedBy: 'ingest-review-from-url.js',
    };
    safeWriteReview(existing.path, updated, { force: true });

    const onDisk = JSON.parse(fs.readFileSync(existing.path, 'utf8'));
    assert.equal(onDisk.publishDate, null);
    assert.equal(onDisk.previousPublishDate, 'January 26th, 2023');
    assert.ok(onDisk.stalePublishDateClearedAt);
    assert.equal(explainExclusion(onDisk, SHOW, existing.path), null);
  });
});

describe('BRO-4655: resolveCritic promotes first-name-only byline to outlet defaultCritic', () => {
  const { resolveCritic } = createRequire(import.meta.url)('./lib/resolve-critic.js');
  const nyt = { defaultCritic: 'Jonathan Mandell', standingCoverage: true };
  test('single-token byline matching defaultCritic first name -> full name', () => {
    assert.equal(resolveCritic({ byline: 'Jonathan', outletEntry: nyt }), 'Jonathan Mandell');
    assert.equal(resolveCritic({ byline: 'jonathan', outletEntry: nyt }), 'Jonathan Mandell');
  });
  test('full byline, other first name, and no outlet entry are untouched', () => {
    assert.equal(resolveCritic({ byline: 'Jonathan Mandell', outletEntry: nyt }), 'Jonathan Mandell');
    assert.equal(resolveCritic({ byline: 'Sam', outletEntry: nyt }), 'Sam');
    assert.equal(resolveCritic({ byline: 'Jonathan' }), 'Jonathan');
  });
  test('empty/Unknown byline falls back to defaultCritic only with standingCoverage', () => {
    assert.equal(resolveCritic({ byline: null, outletEntry: nyt }), 'Jonathan Mandell');
    assert.equal(resolveCritic({ byline: 'Unknown', outletEntry: nyt }), 'Jonathan Mandell');
    assert.equal(resolveCritic({ byline: null, outletEntry: { defaultCritic: 'X Y' } }), 'Unknown');
  });
  test('multiAuthor outlets never get defaultCritic; explicit --critic wins', () => {
    const multi = { ...nyt, multiAuthor: true };
    assert.equal(resolveCritic({ byline: 'Jonathan', outletEntry: multi }), 'Jonathan');
    assert.equal(resolveCritic({ byline: null, outletEntry: multi }), 'Unknown');
    assert.equal(resolveCritic({ criticArg: 'Jon', byline: 'Jonathan', outletEntry: nyt }), 'Jon');
  });
  test('stage meta beats defaultCritic fallback', () => {
    assert.equal(resolveCritic({ stageCritic: 'Anna James', outletEntry: nyt }), 'Anna James');
  });
});

// BRO-3142: an ingest with an unresolved critic ("Unknown") must not merge a real
// press-night review into a same-outlet flagged PREVIEW file and inherit its
// wrongShow / isNonReview / invalid-tier flags. The writer retires the flagged
// preview to _superseded-misattributed/ and writes a clean new file.
describe('BRO-3142: real review vs same-outlet flagged preview at the Unknown-critic slot', () => {
  const { createOrMergeReviewFile } = require('./lib/review-file-writer.js');
  const SHOW_ID = 'kimberly-akimbo-off-west-end-2026';
  // A url no non-review pattern knows: a known news url (first-look-...) is swapped in place instead (BRO-4430, BRO-8618).
  const PREVIEW_URL = 'https://theatreweekly.com/kimberly-akimbo-company-meets-the-press-at-hampstead/';
  const REVIEW_URL = 'https://theatreweekly.com/review-kimberly-akimbo-at-hampstead-theatre/';
  // Fixture show so the supersede decision does not depend on live data/shows.json.
  const FIXTURE_SHOW = { id: SHOW_ID, title: 'Kimberly Akimbo', venue: 'Hampstead Theatre', openingDate: '2026-09-09' };
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro3142-'));
    fs.mkdirSync(path.join(dir, SHOW_ID));
    fs.writeFileSync(path.join(dir, SHOW_ID, 'theatre-weekly--unknown.json'), JSON.stringify({
      showId: SHOW_ID, outletId: 'theatre-weekly', outlet: 'Theatre Weekly', criticName: 'Unknown',
      url: PREVIEW_URL, publishDate: '2026-09-03', wrongShow: true, isNonReview: true, contentTier: 'invalid',
    }));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('real review lands clean; preview is preserved in _superseded-misattributed', () => {
    const input = {
      outletId: 'theatre-weekly', outlet: 'Theatre Weekly', criticName: 'Unknown', url: REVIEW_URL,
      source: 'submit-review-form',
      fields: { fullText: 'Kimberly Akimbo review text. '.repeat(60), publishDate: '2026-09-10' },
    };
    const dry = createOrMergeReviewFile(SHOW_ID, input, { dryRun: true, reviewTextsDir: dir, show: FIXTURE_SHOW });
    assert.equal(dry.action, 'would-supersede');
    assert.equal(dry.supersededUrl, PREVIEW_URL);

    const res = createOrMergeReviewFile(SHOW_ID, input, { reviewTextsDir: dir, show: FIXTURE_SHOW });
    assert.equal(res.action, 'new');
    const written = JSON.parse(fs.readFileSync(res.filepath, 'utf8'));
    assert.equal(written.url, REVIEW_URL);
    for (const flag of ['wrongShow', 'wrongProduction', 'isNonReview']) assert.ok(!written[flag], `${flag} must not be inherited`);
    assert.notEqual(written.contentTier, 'invalid');
    const kept = JSON.parse(fs.readFileSync(res.supersededTo, 'utf8'));
    assert.equal(kept.url, PREVIEW_URL);
    assert.equal(kept.wrongShow, true);
  });
});

// BRO-4478: Così fan tutte independent--unknown.json was stuck >24h because its
// URL was a Google /goto?url=CAE... stub. The CLI must refuse such a URL
// before any fetch tier runs, and must not write a review file.
describe('BRO-4478: unresolvable /goto redirect URL is refused before fetch', () => {
  const { spawnSync } = require('node:child_process');
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ingest-review-from-url.js');
  const showId = JSON.parse(fs.readFileSync(path.join(path.dirname(script), '..', 'data', 'shows.json'), 'utf8')).shows[0].id;
  for (const url of [
    '/goto?url=CAESZwHrOzAVCX-UdB0BPVpxILU1p--M04NhSSNmWGF9CXhgwdpEIpkWRA',
    'https://webcache.googleusercontent.com/search?q=cache:example.com/review',
  ]) {
    test(`exit 1, no fetch attempted: ${url.slice(0, 40)}`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro4478-'));
      try {
        const r = spawnSync('node', [script, `--show=${showId}`, `--url=${url}`, '--outlet=independent', '--caller=test', `--data-dir=${dir}`],
          { encoding: 'utf8', timeout: 30000 });
        assert.equal(r.status, 1);
        assert.match(r.stderr, /unresolvable redirect/);
        assert.doesNotMatch(r.stdout + r.stderr, /Playwright|scraping methods failed/);
        assert.deepEqual(fs.readdirSync(dir), []);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  }
});

// BRO-7934: no ingest without a named caller (provenance), dry runs exempt.
describe('BRO-7934: --caller is required on every ingest', () => {
  const { spawnSync } = require('node:child_process');
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ingest-review-from-url.js');
  const showId = JSON.parse(fs.readFileSync(path.join(path.dirname(script), '..', 'data', 'shows.json'), 'utf8')).shows[0].id;
  const run = (extra, env = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7934-'));
    try {
      const r = spawnSync('node', [script, `--show=${showId}`, '--url=/goto?url=CAESZwHrOzAVCX', '--outlet=independent', `--data-dir=${dir}`, ...extra],
        { encoding: 'utf8', timeout: 30000, env: { ...process.env, INGEST_CALLER: '', ...env } });
      return { r, files: fs.readdirSync(dir) };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  test('no caller: exit 2 with a clear message, before any fetch', () => {
    const { r, files } = run([]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--caller=<slug>.*required/);
    assert.deepEqual(files, []);
  });
  test('an invalid caller slug counts as missing', () => assert.equal(run(['--caller=Not A Slug!']).r.status, 2));
  test('--caller or INGEST_CALLER passes the gate (reaches the URL check, exit 1)', () => {
    assert.equal(run(['--caller=manual']).r.status, 1);
    assert.equal(run([], { INGEST_CALLER: 'manual' }).r.status, 1);
  });
  test('--dry-run is exempt', () => assert.notEqual(run(['--dry-run']).r.status, 2));
});
