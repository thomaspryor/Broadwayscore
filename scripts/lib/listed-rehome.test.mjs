import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const { listedRehomeProblem, rehomedReview } = require('./listed-rehome.js');
const { plan, applyMoves } = require('../rehome-listed-reviews.js');
const { rollbackReviewTexts } = require('./review-texts-rollback.js');

const target = { id: 'act-2013', title: 'Act', openingDate: '2013-10-09', closingDate: '2013-12-01' };
const rv = (o = {}) => ({ showId: 'act-2016', wrongProduction: true, wrongProductionNote: 'Cross-market', publishDate: '2013-10-10', url: 'https://a.co.uk/1', outletId: 'guardian', ...o });

test('refuses everything that must not move', () => {
  const p = (j, t = target, o) => listedRehomeProblem(j, t, o);
  assert.equal(p(rv()), null);
  assert.equal(p(rv(), null), 'target-show-missing');
  assert.equal(p(rv({ wrongShow: true })), 'wrong-show');
  assert.equal(p(rv({ duplicateOf: 'x' })), 'duplicate');
  assert.equal(p(rv({ _locked: true })), 'held-approved-fix');
  assert.equal(p(rv({ publishDate: null })), 'no-date');
  assert.equal(p(rv({ publishDate: '2016-06-01' })), 'outside-run');
  assert.equal(p(rv(), target, { destExists: true }), 'already-on-target');
  assert.equal(p(rv(), target, { liveUrlsOnTarget: new Set([require('./orphan-production-clusters.js').urlKey('https://a.co.uk/1')]) }), 'same-url-on-target');
});

test('an approved "wrong production" verdict on the old page does not hold the move or follow the review', () => {
  const verdict = { fixId: 'a', field: 'wrongProduction', newValue: true, at: '2026-12-27T07:08:19.532Z', boundTo: { url: 'a.co.uk/1', contentHash: 'excerpt-only' } };
  const j = rv({ approvedFixes: [verdict, { fixId: 'b', field: 'originalScore', newValue: null, at: '2026-12-27T01:10:43.998Z' }] });
  assert.equal(listedRehomeProblem(j, target), null);
  const d = rehomedReview(j, target, 'act-2016');
  assert.ok(!d.wrongProduction);
  assert.deepEqual(d.approvedFixes.map((a) => a.field), ['originalScore']);
  assert.equal(j.approvedFixes.length, 2);
  assert.equal(listedRehomeProblem(rv({ approvedFixes: [{ ...verdict, field: 'wrongShow' }] }), target), 'held-approved-fix');
});

test('the moved copy counts on its new page and leaves the input alone', () => {
  const j = rv();
  const d = rehomedReview(j, target, 'act-2016');
  assert.ok(!d.wrongProduction);
  assert.equal(d.showId, 'act-2013');
  assert.equal(d.reroutedFrom, 'act-2016');
  assert.ok(!d.wrongProductionOverride, 'no blanket exemption from later production checks');
  assert.equal(j.wrongProduction, true);
});

test("the ensemble's wrong-production rejection of the old page does not follow the review", () => {
  const rejected = { rejectionReason: 'wrong_production', rejectedAt: '2026-02-05T01:29:07.264Z', rejectedBy: 'ensemble-scoreability-check', rejectionReasoning: 'openai: not the current Broadway run', incompleteDetail: 'Wrong production' };
  const { isRejectedByReasonExclusion, isRejectedAtExclusion } = require('./review-guards.js');
  const j = rv({ ...rejected, wrongProduction: undefined, fullText: 'A real review. '.repeat(60) });
  assert.equal(isRejectedByReasonExclusion(j), true, 'hidden on the old page');
  const d = rehomedReview(j, target, 'act-2016');
  assert.equal(isRejectedByReasonExclusion(d) || isRejectedAtExclusion(d), false, 'counts on the new one');
  assert.equal(d.rejectionBeforeMove.reason, 'wrong_production');
  assert.ok(!d.incompleteDetail);
  // Verdicts about the text itself are not about the page, so they stand.
  for (const reason of ['wrong_show', 'not_a_review', 'garbage_text']) assert.equal(rehomedReview(rv({ ...rejected, rejectionReason: reason }), target, 'act-2016').rejectionReason, reason);
  // The plan executor's plain cross-folder move follows the same rule; a flag that stands keeps its rejection.
  const { clearStaleLocationFlags } = require('./review-file-move.js');
  const m = clearStaleLocationFlags({ ...j, assignedScore: 60 }, 'act-2016');
  assert.deepEqual([m.cleared, m.next.needsRescore], [['rejectionReason'], true], 'the scorer judges it again');
  assert.equal(clearStaleLocationFlags({ ...j, assignedScore: null }, 'act-2016').next.needsRescore, undefined, 'an unscored file queues on its own');
  assert.equal(clearStaleLocationFlags({ ...j, _locked: true }, 'act-2016').cleared.length, 0);
  assert.equal(clearStaleLocationFlags({ ...j, wrongProduction: true, wrongProductionReason: 'llm' }, 'act-2016').next.rejectionReason, 'wrong_production');
});

const PARKED = 'At the Donmar, Act is a taut evening that never lets its audience settle. '.repeat(30);
const parked = (o = {}) => rv({ fullText: null, wrongFullText: PARKED, tierReason: 'Wrong production', contentTier: 'stub', incompleteReason: 'partial_text', ...o });

test('a review whose text was set aside as another run gets it back on its own page', () => {
  const d = rehomedReview(parked(), target, 'act-2016');
  assert.equal(d.fullText, PARKED);
  assert.equal(d.contentTier, 'complete');
  assert.ok(d.releasedBodyRestoredAt);
  // Text set aside for any other reason, or that never names the show, stays aside.
  for (const o of [{ incompleteReason: 'url_content_mismatch' }, { contentMismatchNote: 'x' }, { tierReason: 'Paywall' }, { wrongFullText: 'Another play entirely, with a fine actor. '.repeat(60) }]) {
    assert.equal(rehomedReview(parked(o), target, 'act-2016').fullText, null, JSON.stringify(o).slice(0, 60));
  }
});

test('--moved gives back the text of reviews moved earlier, capped, and never makes a second copy of a live text', () => {
  const root = makeTmpDir({ after }, 'moved-');
  const put = (rel, d) => { fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), JSON.stringify(d)); };
  const moved = (o) => parked({ wrongProduction: undefined, wrongProductionNote: undefined, showId: 'act-2013', showTitle: 'Act', reroutedFrom: 'act-2016', reroutedAt: '2026-12-27T00:00:00Z', ...o });
  put('act-2013/guardian--a.json', moved());
  put('act-2016/guardian--stub.json', { showId: 'act-2016', outletId: 'guardian', url: 'https://a.co.uk/1', fullText: null }); // an empty copy is no copy
  const other = 'Act at the Donmar is brisk, funny and over before you know it, thank heavens. '.repeat(30);
  put('act-2013/thestage--b.json', moved({ outletId: 'thestage', url: 'https://b.co.uk/2', wrongFullText: other }));
  put('act-2016/thestage--c.json', { showId: 'act-2016', outletId: 'thestage', url: 'https://b.co.uk/3', fullText: `Advertisement\n\n${other}` });
  const run = (...a) => spawnSync(process.execPath, [new URL('../restore-released-quarantined-body.js', import.meta.url).pathname, '--moved', `--dir=${root}`, ...a], { encoding: 'utf8' });
  assert.equal(run('--apply', '--max=0').status, 1);
  assert.equal(run('--apply').status, 1, 'a cap is required');
  const r = run('--apply', '--max=1');
  assert.equal(r.status, 0, r.stderr);
  const read = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
  assert.equal(read('act-2013/guardian--a.json').fullText, PARKED);
  assert.equal(read('act-2013/thestage--b.json').fullText, null);
  const cli = (...a) => spawnSync(process.execPath, [new URL('../restore-released-quarantined-body.js', import.meta.url).pathname, `--dir=${root}`, ...a], { encoding: 'utf8' });
  assert.equal(cli('--file=act-2013/thestage--b.json', '--apply').status, 1, 'naming the file does not get round it');
  assert.equal(cli('--scan').status, 0, 'a skipped copy does not turn the daily scan red');
  put('act-2013/observer--d.json', moved({ outletId: 'observer', url: 'https://b.co.uk/4', wrongFullText: 'Act is a small wonder in a small room, and nobody wants to leave. '.repeat(30) }));
  assert.equal(cli('--scan').status, 1, 'one that could come back does');
});

test('the script moves only the expected count, and a re-run is safe', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rehome-'));
  const dir = path.join(root, 'review-texts');
  fs.mkdirSync(path.join(dir, 'act-2016'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'act-2016', 'guardian--a.json'), JSON.stringify(rv()));
  fs.writeFileSync(path.join(dir, 'act-2016', 'thestage--b.json'), JSON.stringify(rv({ url: 'https://a.co.uk/2', publishDate: '2016-06-01' })));
  const spec = { 'act-2013': ['act-2016/guardian--a.json', 'act-2016/thestage--b.json'] };
  const { moves, skipped } = plan(spec, [target], dir);
  assert.deepEqual([moves.length, skipped.map((s) => s.why)], [1, ['outside-run']]);
  assert.throws(() => plan({ 'act-2013': ['../x/y.json'] }, [target], dir), /bad file name/);
  assert.throws(() => plan({ 'act-2013': ['act-2016/guardian--a.json', 'act-2016/guardian--a.json'] }, [target], dir), /listed twice/);
  // a source that vanishes mid-way: the first move is undone too
  assert.throws(() => applyMoves([...moves, { ...moves[0], from: path.join(dir, 'gone.json'), to: path.join(dir, 'act-2013', 'gone.json') }]));
  assert.ok(fs.existsSync(path.join(dir, 'act-2016', 'guardian--a.json')));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'act-2013')), []);
  const showsFile = path.join(root, 'shows.json');
  const specFile = path.join(root, 'spec.json');
  fs.writeFileSync(showsFile, JSON.stringify({ shows: [target] }));
  fs.writeFileSync(specFile, JSON.stringify(spec));
  const run = (n) => spawnSync(process.execPath, [path.join(import.meta.dirname, '../rehome-listed-reviews.js'), specFile, '--apply', `--expect=${n}`],
    { env: { ...process.env, SHOWS_FILE: showsFile, REVIEW_TEXTS_DIR: dir }, encoding: 'utf8' });
  assert.equal(run(2).status, 1);
  assert.ok(fs.existsSync(path.join(dir, 'act-2016', 'guardian--a.json')), 'a refused run writes nothing');
  assert.equal(run(1).status, 0);
  assert.ok(fs.existsSync(path.join(dir, 'act-2013', 'guardian--a.json')));
  assert.ok(!fs.existsSync(path.join(dir, 'act-2016', 'guardian--a.json')));
  assert.equal(run(1).status, 0, 'second run: already moved counts as done');
  // the site's own checks fetched the same article onto the new page first: done, unless the old copy still counts
  const old = path.join(dir, 'act-2016', 'guardian--a.json');
  fs.writeFileSync(old, JSON.stringify(rv()));
  const there = plan(spec, [target], dir);
  assert.deepEqual([there.moves.length, there.skipped[0].why], [0, 'already-there']);
  assert.equal(run(1).status, 0);
  assert.ok(fs.existsSync(old));
  fs.writeFileSync(old, JSON.stringify(rv({ wrongProduction: undefined })));
  assert.equal(run(1).status, 1, 'a copy still counting on the old page is not done');
  fs.writeFileSync(old, JSON.stringify(rv({ url: 'https://a.co.uk/other' })));
  assert.equal(run(1).status, 1, 'another article under the same file name is not done');
  fs.rmSync(root, { recursive: true, maxRetries: 10, retryDelay: 50 });
});

test('a failed plan undoes review moves in CI and never touches a local clone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-'));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' });
  git('init', '-q');
  fs.mkdirSync(path.join(dir, 'a'));
  fs.writeFileSync(path.join(dir, 'a', 'r.json'), '{}');
  git('add', '-A'); git('commit', '-qm', 'x');
  const move = () => { fs.mkdirSync(path.join(dir, 'b'), { recursive: true }); fs.renameSync(path.join(dir, 'a', 'r.json'), path.join(dir, 'b', 'r.json')); };
  move();
  assert.equal(rollbackReviewTexts(dir, { ci: false }), false);
  assert.ok(fs.existsSync(path.join(dir, 'b', 'r.json')));
  assert.equal(rollbackReviewTexts(dir, { ci: true }), true);
  assert.ok(fs.existsSync(path.join(dir, 'a', 'r.json')));
  assert.ok(!fs.existsSync(path.join(dir, 'b')));
  fs.rmSync(dir, { recursive: true, maxRetries: 10, retryDelay: 50 });
});

test('a stored date from outside the run is dropped when the URL places the review in it', () => {
  const j = rv({ url: 'https://a.co.uk/2013/10/12/act', publishDate: '2012-12-13' });
  assert.equal(listedRehomeProblem(j, target), null);
  const d = rehomedReview(j, target, 'act-2016');
  assert.equal(d.publishDate, null);
  assert.equal(d.publishDateRejected, '2012-12-13');
  assert.equal(rehomedReview(rv(), target, 'act-2016').publishDate, '2013-10-10');
});

test('a moved review never brings along the text of a review that counts elsewhere', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rehome-')), 'review-texts');
  fs.mkdirSync(path.join(dir, 'act-2016'), { recursive: true });
  const text = (w) => `${w} `.repeat(120);
  const put = (f, o) => fs.writeFileSync(path.join(dir, 'act-2016', f), JSON.stringify(rv(o)));
  put('njcom--kelly.json', { url: 'https://nj.com/2016', wrongProduction: false, publishDate: '2016-06-06', fullText: `\n  ${text('borrowed')}` });
  put('towleroad--kumar.json', { url: 'https://t.com/2013', fullText: text('borrowed'), llmScore: { score: 81 }, assignedScore: 82, showScoreExcerpt: 'kept' });
  put('nytimes--a.json', { url: 'https://nyt.com/2013', fullText: text('own'), llmScore: { score: 70 } });
  const { moves, borrowed } = plan({ 'act-2013': ['act-2016/towleroad--kumar.json', 'act-2016/nytimes--a.json'] }, [target], dir);
  assert.deepEqual(borrowed, [{ rel: 'act-2016/towleroad--kumar.json', twin: 'act-2016/njcom--kelly.json' }]);
  const [a, b] = moves.map((m) => m.data);
  assert.deepEqual([a.fullText, a.llmScore, a.assignedScore, a.showScoreExcerpt, a.needsRefetch], [null, undefined, undefined, 'kept', true]);
  assert.equal(b.llmScore.score, 70);
  assert.equal(b.fullText, text('own'));
  fs.rmSync(path.dirname(dir), { recursive: true, force: true, maxRetries: 5 });
});
