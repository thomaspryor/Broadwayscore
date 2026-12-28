// BRO-10032: two jobs save the same review. The later push came from an older checkout, and the
// rebase dropped the star the first job had just read (16 files in one checkpoint on 2026-12-27).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'x-2024', title: 'X' }, { id: 'hamilton', title: 'Hamilton' }]));
const { reconcileProtectedFields, STAR_FIELDS } = require('../../scripts/lib/restore-protected-fields.js');
const { prefetchDiscoveredArticle, applyPrefetch } = require('../../scripts/lib/discovery-prefetch.js');
const { captureStarFromTextOrPage, STAR_CAPTURE_FIELDS } = require('../../scripts/lib/published-star-capture.js');

const RESTORE = path.resolve('scripts/lib/restore-protected-fields.js');
const body = 'A slight but entertaining case for the sleuth, performed with care by a strong cast. '.repeat(8).trim();
const stub = { showId: 'x-2024', outletId: 'thestage', outlet: 'The Stage', criticName: 'A Critic', url: 'https://www.thestage.co.uk/reviews/x-review', source: 'ingest-urls', contentTier: 'stub' };
const star = { originalScore: '3/5 stars', originalScoreNormalized: 60, originalScoreSource: 'stage-star-svg' };
const collected = { ...stub, fullText: body, contentTier: 'complete', textFetchedAt: '2026-12-27T08:35:31.170Z', dateSource: 'html-page', ...star, scoreSource: 'stage-star-svg' };
const failed = { ...stub, incompleteReason: 'scraper_garbage', incompleteDetail: 'Show not mentioned', fetchDiscoveryAbandoned: true };
const run = (local, remote, base) => { const l = structuredClone(local); reconcileProtectedFields(l, remote, structuredClone(local), { staleCheckoutGuard: true, base }); return l; };

test('a failed older fetch does not take the star off a review another run just collected', () => {
  for (const base of [stub, undefined]) {
    const out = run(failed, collected, base);
    assert.equal(out.fullText, body);
    assert.equal(out.originalScore, '3/5 stars');
    assert.equal(out.originalScoreNormalized, 60);
    assert.equal(out.scoreSource, 'stage-star-svg');
    assert.equal(out.incompleteReason, undefined, 'the failed fetch no longer describes this file');
    assert.equal(out.fetchDiscoveryAbandoned, undefined);
  }
  assert.equal(run(failed, collected, stub).dateSource, 'html-page', 'the date source comes back too');
});

test('a star and its rescore flag added to a review both sides already hold survive', () => {
  const base = { ...stub, fullText: body, contentTier: 'complete' };
  const remote = { ...base, ...star, needsRescore: true, rescoreReason: 'late-star-anchor' };
  const scoredWithoutStar = { ...base, assignedScore: 76, scoreSource: 'llm-v6' };
  const out = run(scoredWithoutStar, remote, base);
  assert.equal(out.originalScore, '3/5 stars');
  assert.equal(out.needsRescore, true);
  assert.equal(out.scoreSource, 'llm-v6', 'our own score keeps its label');
  assert.equal(out.assignedScore, 76);
});

test('a star we removed, cleared, or filed elsewhere stays off', () => {
  const base = { ...stub, fullText: body, contentTier: 'complete' };
  const remote = { ...base, ...star };
  const off = (local, b = base) => assert.equal(run(local, remote, b).originalScore ?? null, null, JSON.stringify(local).slice(-160));
  off({ ...base, contentTierReason: 'x' }, remote); // base held it: we removed it
  off({ ...base, originalScoreCleared: true });
  off({ ...base, originalScore: null, approvedFixes: [{ fixId: 'f', field: 'originalScore', newValue: null, at: '2026-12-27T00:00:00Z' }] });
  off({ ...base, aggregatorStars: '3/5', scoreSource: 'show-score-stars' });
  off({ ...base, humanReviewScore: 55 });
  off({ ...base, url: 'https://www.thestage.co.uk/reviews/other' });
  off({ ...base, contentTierReason: 'x' }, null); // no base: cannot tell, leave it
});

test('both jobs created the file, or read its text slightly differently: the star still comes back', () => {
  const ours = { ...stub, fullText: body, contentTier: 'complete' };
  assert.equal(run(ours, { ...ours, ...star }, {}).originalScore, '3/5 stars');
  assert.equal(run({ ...ours, fullText: `${body} One more line.` }, { ...ours, ...star }, stub).originalScore, '3/5 stars');
  const out = run({ ...ours, originalScore: '3/5 stars' }, { ...ours, ...star }, stub);
  assert.equal(out.originalScoreNormalized, 60, 'a kept star gets its lost details back');
});

test('verdicts, scores and dates keep their own rules', () => {
  const base = { ...stub, fullText: body, contentTier: 'complete' };
  const cv = { ...base, contentVerification: { isValid: false, wrongProduction: true }, flaggedForReview: true };
  const human = run({ ...base, wrongProductionManualClear: true }, cv, base);
  assert.notEqual(human.contentVerification?.wrongProduction, true);
  assert.equal(human.contentVerification?.isValid, undefined);
  assert.equal(human.flaggedForReview, undefined);
  const at = (h, assignedScore) => ({ assignedScore, llmScore: { score: assignedScore, scoredAt: `2026-12-27T${h}:00:00Z` }, rescoreCompletedAt: `2026-12-27T${h}:00:00Z` });
  const { rescoreCompletedAt, ...localScored } = at('09', 60);
  assert.equal(run({ ...base, ...localScored }, { ...base, ...at('10', 80) }, { ...base, assignedScore: 50 }).assignedScore, 80);
  const dated = run({ ...base, publishDate: '2026-12-01' }, { ...base, publishDate: '2026-12-09', dateSource: 'html-page' }, base);
  assert.equal(dated.publishDate, '2026-12-01');
  assert.equal(dated.dateSource, undefined, 'a source never moves onto another date');
});

test('every field a star capture writes is one the restore brings back; other JSON is left alone', () => {
  assert.deepEqual(STAR_CAPTURE_FIELDS.filter((f) => !STAR_FIELDS.includes(f)), []);
  const queue = [{ id: 1 }];
  reconcileProtectedFields(queue, [{ id: 1 }, { id: 2 }], null, { staleCheckoutGuard: true, base: [] });
  assert.equal(queue.length, 1);
  const ledger = { a: 1 };
  reconcileProtectedFields(ledger, { a: 1, b: 2 }, null, { staleCheckoutGuard: true, base: { a: 1 } });
  assert.deepEqual(ledger, { a: 1 });
});

test('through git: a shallow, stale checkout that rebases with -X theirs keeps the star', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro10032-'));
  try {
    const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    const git = (cwd, ...a) => execFileSync('git', a, { cwd, env, stdio: 'pipe', encoding: 'utf8' });
    const [origin, a, b] = ['o.git', 'a', 'b'].map((d) => path.join(root, d));
    const F = 'x-2024/thestage--a-critic.json';
    const put = (d, v) => { fs.mkdirSync(path.join(d, 'x-2024'), { recursive: true }); fs.writeFileSync(path.join(d, F), JSON.stringify(v, null, 2) + '\n'); };
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(root, 'clone', '-q', origin, a);
    put(a, { ...stub, note: 1 }); git(a, 'add', '-A'); git(a, 'commit', '-qm', '0');
    put(a, stub); git(a, 'commit', '-qam', '1'); git(a, 'push', '-q', 'origin', 'HEAD:main');
    git(root, 'clone', '-q', '--depth=1', `file://${origin}`, b);
    put(a, collected); git(a, 'commit', '-qam', 'collected'); git(a, 'push', '-q', 'origin', 'HEAD:main');
    put(b, failed); git(b, 'commit', '-qam', 'failed');
    git(b, 'fetch', '-q', 'origin', 'main'); git(b, 'rebase', '-q', '-X', 'theirs', 'origin/main');
    execFileSync('node', [RESTORE, 'origin/main'], { cwd: b, env, stdio: 'pipe' });
    const out = JSON.parse(fs.readFileSync(path.join(b, F), 'utf8'));
    assert.equal(out.originalScore, '3/5 stars');
    assert.equal(out.fullText, body);
    assert.equal(out.dateSource, 'html-page', 'the common base was readable in a shallow clone');
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

const drawn = `<html><head><title>Hamilton review</title></head><body>www.whatsonstage.com<h1>Hamilton review</h1><div class="article-star-rating-container">${'<img src="/img/yellow.png">'.repeat(4)}<img src="/img/star-grey.png"></div><article><p>Hamilton review. ${body}</p></article>${' '.repeat(600)}</body></html>`;

test('a searched-for review hands its page to the writer, where a drawn star is read', async () => {
  const pre = await prefetchDiscoveredArticle('https://www.whatsonstage.com/news/hamilton-review_1/', { fetchPageFn: async () => ({ content: drawn }) });
  const input = applyPrefetch({ criticName: 'Unknown', fields: {} }, pre);
  assert.equal(input.html, drawn);
  assert.equal(input.sectionOfPage, undefined);
  assert.equal('html' in input.fields, false, 'the page itself is never stored');
  const saved = { ...stub, outletId: 'whatsonstage', outlet: 'WhatsOnStage', url: 'https://www.whatsonstage.com/news/hamilton-review_1/', contentTier: 'complete', ...input.fields };
  assert.equal(captureStarFromTextOrPage(saved, input.html, { show: { id: 'hamilton', title: 'Hamilton' } }), true);
  assert.equal(saved.originalScore, '4/5 stars');
  assert.equal(applyPrefetch({ fields: {} }, { html: 'x', sectionOfPage: true }).sectionOfPage, true);
});
