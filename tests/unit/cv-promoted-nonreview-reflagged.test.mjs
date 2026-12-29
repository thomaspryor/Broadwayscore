// BRO-10200: real reviews labelled "not a review" on shows older than a year were never rechecked,
// and one re-flagged after the script's own clear was mistaken for a human decision.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { selectCvPromotedNonReview, isCvPromotedNonReviewCandidate, isUnansweredVerdict, reverifyExitCode, alreadyReverified, lastModelVerdict, previousVerificationOf, splitNulledFindings } = require('../../scripts/lib/cv-promoted-nonreview-selector.js');
const { contentHash, callWithFallback } = require('../../scripts/lib/content-verifier.js');
const { isStuckCvPromotedNonReview } = require('../../scripts/lib/unadjudicated-cv-flags.js');

const base = { isNonReview: true, isNonReviewReason: 'CV-promoted (not a review): x', fullText: 'x'.repeat(400) };

test('a review re-flagged after its own clear is rechecked, a human hold is not', () => {
  for (const nonReviewOverride of ['reverify-stale-cv-promoted.js: The content is a clear review', 'reverify-nulled-cv-promoted.js: clean',
    'collect-review-texts: consent-layer refetch re-verified as a review (BRO-4185 A)', 'Auto-recovered: confidence=high, signals=[a]']) {
    assert.equal(isCvPromotedNonReviewCandidate({ ...base, nonReviewOverride }), true, nonReviewOverride);
  }
  assert.equal(isCvPromotedNonReviewCandidate({ ...base, nonReviewOverride: 'human' }), false);
  assert.equal(isCvPromotedNonReviewCandidate({ ...base, nonReviewOverride: true }), false);
  const stuck = { ...base, contentVerificationPromoted: 'rebuild', contentVerification: { articleType: 'review', confidence: 'high' } };
  assert.equal(isStuckCvPromotedNonReview({ ...stuck, nonReviewOverride: 'reverify-stale-cv-promoted.js: ok' }), true);
  assert.equal(isStuckCvPromotedNonReview({ ...stuck, nonReviewOverride: 'human' }), false);
});

test('includeOlderPure adds older rows only when that label is the sole flag, newest show first', (t) => {
  const dir = makeTmpDir(t, 'bro10200-');
  const put = (show, file, d) => { fs.mkdirSync(path.join(dir, show), { recursive: true }); fs.writeFileSync(path.join(dir, show, file), JSON.stringify(d)); };
  put('old-2014', 'a--b.json', base);
  put('old-2014', 'c--d.json', { ...base, wrongProduction: true });
  put('old-2014', 'e--f.json', { ...base, wrongShow: true });
  put('old-2014', 'g--h.json', { ...base, duplicateOf: 'a--b.json' });
  put('old-2014', 'i--j.json', { ...base, rejectedAt: '2026-01-01' });
  put('old-2014', 'k--l.json', { ...base, isRoundupArticle: true });
  put('undated', 'a--b.json', base);
  put('new-2026', 'a--b.json', { ...base, wrongShow: true });
  const shows = [{ id: 'undated' }, { id: 'old-2014', openingDate: '2014-04-01' }, { id: 'new-2026', openingDate: '2026-08-10' }];
  const ids = (o) => selectCvPromotedNonReview(dir, shows, o).map((f) => `${f.showId}/${f.file}`);
  assert.deepEqual(ids({ openedSince: '2026-01-01' }), ['new-2026/a--b.json']);
  assert.deepEqual(ids({ openedSince: '2026-01-01', includeOlderPure: true }), ['new-2026/a--b.json', 'old-2014/a--b.json', 'undated/a--b.json']);
});

test('a row an earlier outage stored a keyword verdict on is looked at again', () => {
  assert.equal(alreadyReverified(rechecked('heuristic', 'llm:gemini')), false);
  assert.equal(alreadyReverified(rechecked('llm:claude-haiku', 'llm:gemini')), true);
});

const rechecked = (verifiedBy, before, extra = {}) => ({ ...base, contentVerification: { reverifiedFrom: 'stored-fullText',
  verifiedBy, contentHash: contentHash(base.fullText), previousVerification: before && { verifiedBy: before }, ...extra } });

test('a label only one vendor\'s model has judged is asked again, whichever model repeated it', () => {
  assert.equal(alreadyReverified(rechecked('llm:claude-haiku', 'llm:claude-haiku')), false);
  assert.equal(alreadyReverified(rechecked('llm:claude-sonnet', 'llm:claude-haiku')), false, 'same vendor');
  assert.equal(alreadyReverified(rechecked('llm:claude-haiku', null)), false);
  assert.equal(alreadyReverified(rechecked('llm:claude-haiku', 'heuristic')), false);
  assert.equal(alreadyReverified(rechecked('llm:gemini', 'llm:claude-haiku')), true);
  assert.equal(alreadyReverified(rechecked('llm:gemini', null, { clearRefusal: { guardVersion: 1, codes: ['second-opinion'] } })), true, 'the vote asked several');
  const before = (hash) => rechecked('llm:gemini', null, { previousVerification: { verifiedBy: 'llm:claude-haiku', contentHash: hash } });
  assert.equal(alreadyReverified(before('older text')), false, 'the first opinion was about an earlier fetch');
  assert.equal(alreadyReverified(before(contentHash(base.fullText))), true);
});

test('a recheck leaves out the vendor that gave the verdict, and a cut-off reply goes to the next model', async () => {
  const asked = [];
  const model = (name, reply) => ({ name, call: async () => { asked.push(name); return reply; } });
  const cutOff = '{"isValid": false, "issues": ["Article is a preview, not a rev';
  const chain = [model('claude-haiku', cutOff), model('gemini', '```json\n{"isValid": true}\n```'), model('claude-sonnet', '{"isValid": false}')];
  assert.equal((await callWithFallback('p', { chain })).provider, 'gemini');
  assert.deepEqual(asked, ['claude-haiku', 'gemini']);
  asked.length = 0;
  assert.equal((await callWithFallback('p', { chain, avoidFamilyOf: 'llm:claude-haiku' })).provider, 'gemini');
  assert.equal((await callWithFallback('p', { chain, avoidFamilyOf: 'llm:gemini' })).provider, 'claude-sonnet');
  assert.equal(await callWithFallback('p', { chain: chain.slice(0, 1), avoidFamilyOf: 'llm:claude-haiku' }), null);
  assert.equal(await callWithFallback('p', { chain: [{ name: 'openai', call: async () => '{}' }] }), null, 'an empty object is no verdict');
  assert.deepEqual(asked, ['gemini', 'claude-haiku', 'claude-sonnet']);
  assert.equal((await callWithFallback('p', { chain, avoidFamilyOf: 'heuristic' })).provider, 'gemini', 'no vendor to avoid');
});

test('a keyword verdict does not hide which model gave the label', () => {
  const haiku = { verifiedBy: 'llm:claude-haiku', reasoning: 'r' };
  const cv = { verifiedBy: 'heuristic', previousVerification: haiku };
  assert.equal(lastModelVerdict(cv), haiku);
  assert.equal(previousVerificationOf(cv).verifiedBy, 'llm:claude-haiku');
  assert.equal(lastModelVerdict({ verifiedBy: 'llm:gemini', previousVerification: haiku }).verifiedBy, 'llm:gemini');
  assert.equal(lastModelVerdict({ verifiedBy: 'heuristic' }).verifiedBy, 'heuristic');
  assert.equal(previousVerificationOf(undefined), null);
});

test('a quarantined review stays queued until a second vendor has judged it', (t) => {
  const dir = makeTmpDir(t, 'bro10200-nulled-');
  fs.mkdirSync(path.join(dir, 'show-2024'));
  const put = (file, cv, extra = {}) => fs.writeFileSync(path.join(dir, 'show-2024', file), JSON.stringify({ ...base, fullText: null, wrongFullText: 'x'.repeat(300),
    contentVerificationPromoted: 'rebuild', nulledTextReverifiedAt: '2026-10-10', contentVerification: cv, ...extra }));
  const haiku = { verifiedBy: 'llm:claude-haiku', contentHash: 'a' };
  put('never--rechecked.json', haiku, { nulledTextReverifiedAt: undefined });
  put('same--vendor.json', { ...haiku, previousVerification: haiku });
  put('keyword--verdict.json', { verifiedBy: 'heuristic' });
  put('two--vendors.json', { verifiedBy: 'llm:gemini', contentHash: 'a', previousVerification: haiku });
  put('human--hold.json', haiku, { wrongProductionManualClear: true });
  const out = execFileSync(process.execPath, ['-e', "console.log(JSON.stringify(require('./scripts/audit-stale-cv-hash.js').audit().nulledFindings))"],
    { cwd: new URL('../../', import.meta.url), env: { ...process.env, REVIEW_TEXTS_DIR: dir }, encoding: 'utf8' });
  const { recoverable, alreadyDone } = splitNulledFindings(JSON.parse(out.trim().split('\n').pop()));
  assert.deepEqual(recoverable.map((f) => f.file).sort(), ['keyword--verdict.json', 'never--rechecked.json', 'same--vendor.json']);
  assert.equal(alreadyDone, 2);
});

test('both sweeps ask another vendor, never store a verdict no model gave, and fail when none answers', () => {
  const src = (f) => fs.readFileSync(new URL(`../../scripts/${f}`, import.meta.url), 'utf8');
  assert.match(src('reverify-stale-cv-promoted.js'), /avoidFamilyOf: args\.includes\('--cv-promoted-nonreview'\) \? lastModelVerdict\(data\.contentVerification\)\?\.verifiedBy : null/);
  assert.match(src('reverify-nulled-cv-promoted.js'), /avoidFamilyOf: lastModelVerdict\(data\.contentVerification\)\?\.verifiedBy/);
  for (const f of ['reverify-stale-cv-promoted.js', 'reverify-nulled-cv-promoted.js']) {
    for (const re of [/if \(isUnansweredVerdict\(result\)\) \{/, /stats\.tried\+\+/, /if \(reverifyExitCode\(stats\)\) \{/, /previousVerification: previousVerificationOf\(/]) assert.match(src(f), re, f);
  }
});

test('a verdict no model gave is never stored, and a run with none at all fails', () => {
  for (const v of [undefined, {}, { verifiedBy: 'heuristic' }]) assert.equal(isUnansweredVerdict(v), true);
  for (const verifiedBy of ['llm:claude-haiku', 'skip-short']) assert.equal(isUnansweredVerdict({ verifiedBy }), false);
  assert.equal(reverifyExitCode({ tried: 3, unanswered: 3 }), 1);
  assert.equal(reverifyExitCode({ tried: 3, unanswered: 2 }), 0);
  assert.equal(reverifyExitCode({ tried: 3, unanswered: 2, errors: 1 }), 1);
  assert.equal(reverifyExitCode({ tried: 1, unanswered: 1 }), 0);
  assert.equal(reverifyExitCode({ tried: 0, unanswered: 0 }), 0);
  const src = fs.readFileSync(new URL('../../scripts/reverify-stale-cv-promoted.js', import.meta.url), 'utf8');
  const block = src.match(/if \(isUnansweredVerdict\(result\)\) \{([\s\S]*?)\n      \}/);
  assert.match(block?.[1] || '', /^\s*continue;\s*$/m);
  assert.ok(block.index < src.indexOf('data.contentVerification = {'));
});

test('the weekly job asks for older shows', () => {
  const yml = fs.readFileSync(new URL('../../.github/workflows/reverify-cv-promoted-weekly.yml', import.meta.url), 'utf8');
  assert.match(yml, /^\s*node scripts\/reverify-stale-cv-promoted\.js --cv-promoted-nonreview .*--include-older/m);
});

test('a "not a review" label with no written reason is re-checked, a human or explained one is not', () => {
  const bare = { isNonReview: true, fullText: 'x'.repeat(400) };
  assert.equal(isCvPromotedNonReviewCandidate({ ...bare, nonReviewClassifiedBy: 'gemini', nonReviewType: 'preview' }), true);
  assert.equal(isCvPromotedNonReviewCandidate(bare), true);
  assert.equal(isCvPromotedNonReviewCandidate({ ...bare, isNonReviewReason: 'manual: ticket page' }), false);
  assert.equal(isCvPromotedNonReviewCandidate({ ...bare, nonReviewMethod: 'manual-verified' }), false);
  assert.equal(isCvPromotedNonReviewCandidate({ ...bare, nonReviewClassifiedBy: 'manual-audit-2026-12-13' }), false);
  for (const held of [
    { _locked: true },
    { approvedFixes: [{ field: 'isNonReview' }] },
    { nonReviewFlag: true },
    { rejectionDetail: 'booking page' },
    { rejectedBy: 'manual-contamination-triage' },
  ]) assert.equal(isCvPromotedNonReviewCandidate({ ...bare, ...held }), false, JSON.stringify(held));
});

test('a page whose address says round-up is never cleared as a review, a plain review is', () => {
  const { assessClearSafety } = require('../../scripts/lib/reverify-clear-guards.js');
  const result = { isValid: true, confidence: 'high', articleType: 'review', verifiedBy: 'llm:gemini', reasoning: 'A valid opening-week review.' };
  const codes = (url) => assessClearSafety({ filePath: '/nonexistent/show/a.json', data: { isNonReview: true, url }, show: { title: 'Hamilton' }, result }).refusals.map((r) => r.code);
  for (const url of [
    'https://www.thestage.co.uk/reviews/hamilton-at-victoria-palace-theatre-london--review-round-up',
    'https://www.bestoftheatre.co.uk/blog/post/review-roundup-as-you-like-it-shakespeares-globe',
    'https://www.latimes.com/scandalous-on-broadway-what-did-the-critics-think-20121116-story.html',
    'https://deadline.com/2026/08/game-of-thrones-the-mad-king-reviews-what-critics-saying-1237030057/',
  ]) assert.deepEqual(codes(url), ['roundup-url'], url);
  assert.deepEqual(codes('https://www.londontheatre1.com/reviews/ballet-shoes-national-theatre-review/'), []);
});
