// BRO-7147: an opening whose review window closed with aggregator-cited reviews
// still missing must not grade "on-its-own", and "known" must not be the census
// candidate count (which includes other productions).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const og = require('./opening-grade.js');
// The real inclusion rule loads data/shows.json for its multi-production guards; seed
// them empty so this blocking test never reads live core data (live-data-lane).
require('./review-guards.js').setMultiProdGuardShows([]);

const show = { id: 'medea-off-broadway-2026', title: 'Medea', category: 'off-broadway', openingDate: '2026-10-20' };
const files = Array.from({ length: 6 }, (_, i) => ({ _file: `${show.id}/r${i}.json`, firstSeenAt: '2026-10-21T03:00:00Z', fullText: 'A sharp, funny and moving night at the theater. '.repeat(20) }));
const embargo = og.estimateEmbargoMs(show.openingDate, show.category);
const closed = embargo + (og.AFTER_H + 24) * 3600000;
const open = embargo + 24 * 3600000;
const gapResult = { showId: show.id, censusVerdict: { candidateCount: 11 }, computedAt: new Date(closed - 3600000).toISOString() };

test('closed window with cited reviews still missing grades incomplete, not on-its-own', () => {
  const g = og.gradeOpening({ show, files, gapResult, missingCited: 2, nowMs: closed });
  assert.equal(g.verdict, 'incomplete');
  assert.equal(g.known, 8);
  assert.equal(g.missing, 2);
  assert.match(og.gradeLine(g), /6 reviews live of 8 cited, opening week ended with 2 cited reviews still missing/);
  const s = og.summarize([g])['off-broadway'];
  assert.equal(s.onItsOwn, 0);
  assert.equal(s.incomplete, 1);
  assert.match(og.tallyLine(og.summarize([g]), 14), /Off-Broadway 0 of 1/);
});

test('census candidates (other productions) never inflate known', () => {
  const g = og.gradeOpening({ show, files, gapResult, missingCited: 0, nowMs: closed });
  assert.equal(g.verdict, 'on-its-own');
  assert.equal(g.known, 6);
  assert.equal(g.censusCandidates, 11);
  assert.doesNotMatch(og.gradeLine(g), /cited/);
});

test('open window with missing reviews still reads on-its-own so far', () => {
  const g = og.gradeOpening({ show, files, gapResult, missingCited: 3, nowMs: open });
  assert.equal(g.verdict, 'on-its-own');
  assert.match(og.gradeLine(g), /6 reviews live of 9 cited, ran on its own so far/);
});

test('no audit row leaves known unknown', () => {
  const g = og.gradeOpening({ show, files, gapResult: null, missingCited: null, nowMs: closed });
  assert.equal(g.known, null);
  assert.equal(g.verdict, 'coverage-unknown'); // BRO-7161 F18: unknown is not "nothing missing"
});

test('digest block colours an incomplete opening and older summaries without the field still tally', () => {
  const g = og.gradeOpening({ show, files, gapResult, missingCited: 1, nowMs: closed });
  const html = og.renderOpeningGradesBlock({ from: '2026-10-15', to: '2026-10-29', grades: [g] }, { nowMs: Date.parse('2026-10-25T00:00:00Z') });
  assert.match(html, /#b91c1c/);
  const legacy = { 'off-broadway': { openings: 1, onItsOwn: 1, neededHands: 0, noReviews: 0, notGradable: 0 } };
  assert.match(og.tallyLine(legacy, 14), /Off-Broadway 1 of 1/);
});

test('hand fixes outrank incomplete; a closed window with none live but cited ones out is incomplete', () => {
  const hand = og.gradeOpening({ show, files: [{ ...files[0], ingestOrigin: 'manual', firstSeenAt: new Date(embargo + 3600000).toISOString() }, ...files.slice(1)],
    gapResult, missingCited: 2, nowMs: closed });
  assert.equal(hand.verdict, 'needed-hands');
  const none = og.gradeOpening({ show, files: [], gapResult, missingCited: 2, nowMs: closed });
  assert.equal(none.verdict, 'incomplete');
  assert.match(og.gradeLine(none), /0 reviews live of 2 cited, opening week ended with 2 cited reviews still missing/);
  const stillOpen = og.gradeOpening({ show, files: [], gapResult, missingCited: 2, nowMs: embargo + 3600000 });
  assert.equal(stillOpen.verdict, 'no-reviews');
  assert.match(og.gradeLine(stillOpen), /cited reviews are out but none are on the site yet/);
});

test('no gap audit row means missing and known are unknown, not zero', () => {
  const g = og.gradeOpening({ show, files, gapResult: null, missingCited: null, nowMs: closed });
  assert.equal(g.missing, null);
  assert.equal(g.known, null);
  assert.equal(g.verdict, 'coverage-unknown'); // BRO-7161 F18: unknown is not "nothing missing"
});

// ---- BRO-7161 class guards (F17-F20) ----
const BODY = 'A sharp, funny and moving night at the theater. '.repeat(20);
const iso = (ms) => new Date(ms).toISOString();
const good = (i, extra = {}) => ({ _file: `${show.id}/g${i}.json`, firstSeenAt: iso(embargo + 3600000), fullText: BODY, ...extra });

test('F17: live counts only rebuild-includable files (stubs, non-reviews, placeholders are not live)', () => {
  const junk = [
    { _file: `${show.id}/s1.json`, firstSeenAt: iso(embargo + 3600000) }, // no body, no score
    { _file: `${show.id}/s2.json`, firstSeenAt: iso(embargo + 3600000), fullText: BODY, isNonReview: true },
    { _file: `${show.id}/s3.json`, firstSeenAt: iso(embargo + 3600000), fullText: BODY, isPreviewPlaceholder: true },
  ];
  const g = og.gradeOpening({ show, files: [good(1), ...junk], gapResult, missingCited: 0, nowMs: closed });
  assert.equal(g.live, 1, 'only the real review is live');
  const none = og.gradeOpening({ show, files: junk, gapResult, missingCited: 0, nowMs: closed });
  assert.equal(none.verdict, 'no-reviews', 'three bodiless/non-review files must not read as on-its-own');
  assert.equal(og.isLiveFile(good(2), show), true);
});

test('F18: no audit row, or a stale one, never grades on-its-own; closed empty weeks stay visible', () => {
  assert.equal(og.gradeOpening({ show, files: [good(1)], gapResult: null, missingCited: null, nowMs: closed }).verdict, 'coverage-unknown');
  const stale = { ...gapResult, computedAt: iso(closed - (og.STALE_AUDIT_H + 1) * 3600000) };
  const g = og.gradeOpening({ show, files: [good(1)], gapResult: stale, missingCited: 0, nowMs: closed });
  assert.equal(g.verdict, 'coverage-unknown');
  assert.equal(og.gradeOpening({ show, files: [good(1)], gapResult: { ...gapResult, computedAt: undefined }, missingCited: 0, nowMs: closed }).verdict, 'coverage-unknown', 'row without a timestamp cannot vouch');
  assert.equal(og.gradeOpening({ show, files: [], gapResult: null, missingCited: null, nowMs: closed }).verdict, 'no-reviews', 'closed empty week with no audit row stays visible');
  const empty = og.gradeOpening({ show, files: [], gapResult, missingCited: 0, nowMs: closed });
  assert.equal(empty.verdict, 'no-reviews');
  const sum = og.summarize([empty, g]);
  assert.equal(sum['off-broadway'].noReviewsClosed, 1);
  assert.equal(sum['off-broadway'].coverageUnknown, 1);
  assert.match(og.tallyLine(sum, 14), /Not counted: 1 ended opening week with no reviews found; 1 not graded clean/);
  const html = og.renderOpeningGradesBlock({ from: '2026-10-15', to: '2026-10-29', grades: [{ ...empty, openingDate: '2026-10-25' }] }, { nowMs: Date.parse('2026-10-26T00:00:00Z') });
  assert.match(html, /no reviews were found/);
});

test('F19: a person fixing four shows in one commit is hand work; a named maintenance sweep or a 13-show commit is not', () => {
  const mk = (subject, n) => ({ sha: 'eeeeeeee55', at: iso(embargo + 2 * 86400000), author: 'Tom Pryor', email: 'x@example.com', subject,
    files: [`${show.id}/a--b.json`, ...Array.from({ length: n - 1 }, (_, i) => `other-${i}/a--b.json`)] });
  const run = (c) => og.gradeOpening({ show, files: [good(1)], commits: [c], gapResult, missingCited: 0, nowMs: closed });
  assert.equal(run(mk('add missed reviews for four shows', 4)).verdict, 'needed-hands');
  assert.equal(run(mk('BRO-6745 reverify', 4)).verdict, 'on-its-own');
  for (const subj of ['fix: refresh reviews for hamlet, cats, x, y', 'Fix Hamlet, Cats, Evita, Annie reviews: stamp dates', 'Restore 4 shows reviews after migration bug', 'cleanup']) {
    assert.equal(run(mk(subj, 4)).verdict, 'needed-hands', subj);
  }
  assert.equal(run(mk('add missed reviews', og.SWEEP_CEILING + 1)).verdict, 'on-its-own');
});

test('F20: files first seen after opening week are late rescues, not part of the week; they cannot erase a gap', () => {
  const lateAt = iso(embargo + (og.AFTER_H + 48) * 3600000);
  const files2 = [good(1), good(2, { firstSeenAt: lateAt }), good(3, { firstSeenAt: lateAt })];
  const g = og.gradeOpening({ show, files: files2, gapResult, missingCited: 2, nowMs: closed + 5 * 86400000 });
  assert.equal(g.live, 3);
  assert.equal(g.openingWeekLive, 1);
  assert.equal(g.lateLive, 2);
  assert.equal(g.known, 3, 'late rescues are already included in the opening-week missing count');
  assert.equal(g.verdict, 'incomplete', 'the week ended with cited reviews missing, whatever was rescued later');
  assert.match(og.gradeLine(g), /including 2 added after opening week/);
  assert.doesNotMatch(og.gradeLine(g), /of 5 cited/, 'the owner line must not double-count late rescues');
  // Audit re-run after the rescue shows nothing missing: still not on-its-own.
  const rerun = og.gradeOpening({ show, files: files2, gapResult, missingCited: 0, nowMs: closed + 5 * 86400000 });
  assert.equal(rerun.verdict, 'incomplete');
  assert.match(og.gradeLine(rerun), /ended before 2 reviews were found/);
});

test('BRO-7471: a sweep-added file that is not a live review (show-listing page, wrong production) is no first-pass miss', () => {
  const sweep = (outlet) => ({ sha: 'abcdef1234', at: iso(embargo + 20 * 3600000), author: 'github-actions[bot]', email: 'github-actions[bot]@users.noreply.github.com',
    subject: 'ingest: audit-aggregator-gap auto-ingested review-texts', files: [`${show.id}/${outlet}--x.json`], added: [`${show.id}/${outlet}--x.json`] });
  const run = (fs, outlet) => og.gradeOpening({ show, files: fs, commits: [sweep(outlet)], gapResult, missingCited: 0, nowMs: closed });
  // whatsonstage /shows/ listing page (julius-caesar-globe-off-west-end-2026): present, but never includable.
  const listing = { _file: `${show.id}/whatsonstage--x.json`, outletId: 'whatsonstage', firstSeenAt: '2026-10-21T03:00:00Z', url: 'https://www.whatsonstage.com/shows/london-theatre/off-west-end-theatre/julius-caesar-remixed_1735359/', contentTier: 'invalid', wrongProduction: true, fullText: '' };
  assert.equal((run([good(1), listing], 'whatsonstage').sweepFinds || []).length, 0);
  // a real live review added by the sweep is still a miss
  const real = { ...good(2), _file: `${show.id}/whatsonstage--x.json`, outletId: 'whatsonstage' };
  assert.equal((run([good(1), real], 'whatsonstage').sweepFinds || []).length, 1);
});

test('BRO-7471 review: judge the added file itself (live sibling does not rescue it) and filename outlet wins over stored outletId', () => {
  const mk = (name) => ({ sha: 'abcdef9999', at: iso(embargo + 20 * 3600000), author: 'github-actions[bot]', email: 'github-actions[bot]@users.noreply.github.com',
    subject: 'ingest: audit-aggregator-gap auto-ingested review-texts', files: [`${show.id}/${name}`], added: [`${show.id}/${name}`] });
  const run = (fs, c) => og.gradeOpening({ show, files: fs, commits: [c], gapResult, missingCited: 0, nowMs: closed });
  const sibling = { ...good(2), _file: `${show.id}/whatsonstage--a.json`, outletId: 'whatsonstage' };
  const listing = { _file: `${show.id}/whatsonstage--b.json`, outletId: 'whatsonstage', firstSeenAt: '2026-10-21T03:00:00Z', contentTier: 'invalid', wrongProduction: true, fullText: '' };
  assert.equal((run([good(1), sibling, listing], mk('whatsonstage--b.json')).sweepFinds || []).length, 0);
  const renamed = { ...good(3), _file: `${show.id}/timeout--x.json`, outletId: 'timeout-london' };
  assert.equal((run([good(1), renamed], mk('timeout--x.json')).sweepFinds || []).length, 1);
});

test('BRO-7145: scheduled gap-recovery driver checkpoints are automation, not hand-commits; a person fixing the same file still counts', () => {
  const mk = (subject) => ({ sha: 'dddd111122', at: iso(embargo + 30 * 3600000), author: 'Tom Pryor', email: 'owner@example.com', subject, files: [`${show.id}/guardian--x.json`], added: [] });
  const run = (c) => og.gradeOpening({ show, files, commits: [c], gapResult, missingCited: 0, nowMs: closed });
  assert.notEqual(run(mk('feat: gap-recovery driver checkpoint 5 - 5 accepted (BRO-7171 Stage 2)')).verdict, 'needed-hands');
  assert.notEqual(run(mk('feat: gap-recovery driver final - 4 accepted (BRO-7171 Stage 2)')).verdict, 'needed-hands');
  assert.equal(run(mk('BRO-7041: re-credit Guardian review to the page byline')).verdict, 'needed-hands');
});

test('BRO-7145 parity: the grader recognises the exact subject gap-recovery-driver.js writes', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../gap-recovery-driver.js', import.meta.url), 'utf8');
  const m = src.match(/message: `([^`]*gap-recovery driver[^`]*)`/);
  assert.ok(m, 'driver checkpoint message not found; update AUTOMATED_RECOVERY_SUBJECT');
  const labels = ['checkpoint 3', 'final', ...[...src.matchAll(/flush\('([a-z-]+)'\)/g)].map((x) => x[1])];
  assert.ok(labels.includes('adopt-orphans') && labels.includes('after-error'), 'driver flush labels changed');
  for (const label of labels) {
    const subject = m[1].replace(/\$\{label\}/, label).replace(/\$\{accepted\}/, '3');
    assert.ok(og.isAutomatedRecoveryCommit({ subject }), subject);
  }
});

test('BRO-7145: subject families that used to fall into "other" get a cause class', () => {
  const cases = {
    'gather-reviews: 9 review-text files + 3 pending stubs for safe-house-of': 'discovery-gap',
    'data: Into the Woods West End review fixes (BRO-4875)': 'wrong-label',
    'Manual clear of 3 hand-verified false flags on 2026-09-27': 'wrong-label',
    'fix: adjudicate 2 Data Validation blockers (BRO-3092)': 'wrong-label',
    'fix(BRO-5484): move WEBF Jane Eyre review to Rose Kingston production': 'wrong-label',
    'data: School Girls 2026 - blocklist the New Yorker Goings On listing': 'content-tier',
    'fix(jane-eyre): delete LBO stars-80 empty placeholder': 'content-tier',
    'data: restore NYSR America Who Hurt You review (3/5) wrongly rejected': 'text-gap',
    'data: Catarina - fill The Reviews Hub review body (3749 chars)': 'text-gap',
    'data: School Girls 2026 - name the Chicago Tribune stub after its critic': 'content-tier',
    'reclean-truncated --apply: 3 complete reviews mislabelled truncated': 'content-tier',
    'fix: stubborn enlisting of mirrors': 'other',
    'chore: unrelated tidy': 'other',
  };
  for (const [subject, cause] of Object.entries(cases)) assert.equal(og.causeOfSubject(subject), cause, subject);
});

test('BRO-7145: hand deletions and approved-fix ingests get a cause class, not "other"', () => {
  const del = (source) => og.causeOfSignal({ kind: 'hand-commit', source, fileChange: 'deleted' });
  assert.equal(del('1ad5333b BRO-5823: delete Time Out mirror ingested as outlet harunaenterprisesltd'), 'content-tier');
  assert.equal(del('f2d868d6 on-monitor: drop same-URL duplicate nyt-theater--jonathan.json'), 'duplicate-identity');
  assert.equal(del('1bdad414 on-monitor: drop Vulture slam-frank stub superseded by full-text vulture--jackson'), 'duplicate-identity');
  assert.equal(del('773ff6ed fix(reviews): remove Air Mail event-listing page mis-ingested as PEC review'), 'content-tier');
  assert.equal(del('on-monitor: ingest cleanup, drop old file'), 'other'); // unlabelled: say so, do not guess
  assert.ok(!['discovery-gap', 'text-gap'].includes(del('x'))); // a deletion is never a first-pass miss
  assert.equal(del('on-monitor: drop cross-outlet duplicate'), 'attribution');
  assert.equal(og.causeOfSubject('drop cross-outlet duplicate'), 'attribution');
  assert.equal(og.causeOfSubject('14b07e94 BRO-4695: triage 5 more cross-outlet suspects'), 'attribution');
  assert.equal(og.causeOfSubject('4a77e3b5 revert: cloud-9 times-uk was an interview, not a review (BRO-7569 non_review_url gate)'), 'content-tier');
  assert.equal(og.causeOfFields(['ingest:execute-approved-fix']), 'discovery-gap');
  // mixed-intent subjects: the specific family wins over ingest/refetch words
  assert.equal(og.causeOfSubject('refetch cross-outlet review'), 'attribution');
  assert.equal(og.causeOfSubject('revert ingested interview, not a review'), 'content-tier');
  assert.equal(og.causeOfSubject('drop same-URL copy'), 'duplicate-identity');
  // a hand step's cause is for the grade line; it never feeds the first-pass recurrence classes
  const g = { showId: 's', category: 'off-broadway', signals: [{ kind: 'hand-step', outletId: 'x', cause: 'discovery-gap', at: '2026-11-01T00:00:00Z' }] };
  assert.equal(og.firstPassMisses([g]).length, 0);
  assert.equal(og.causeOfFields(['approvedFix:publishDate', 'ingest:execute-approved-fix']), 'date-guard');
});

test('BRO-7145 review: driver commits stay first-pass-miss evidence (text-gap / discovery-gap) without making the opening needed-hands', () => {
  const mk = (added) => ({ sha: 'eeee222233', at: iso(embargo + 30 * 3600000), author: 'Tom Pryor', email: 'owner@example.com', subject: 'feat: gap-recovery driver checkpoint 2 - 2 accepted (BRO-7171 Stage 2)', files: [`${show.id}/guardian--x.json`], added: added ? [`${show.id}/guardian--x.json`] : [] });
  const run = (c) => og.gradeOpening({ show, files, commits: [c], gapResult, missingCited: 0, nowMs: closed });
  const mod = run(mk(false));
  assert.notEqual(mod.verdict, 'needed-hands');
  assert.deepEqual(og.firstPassMisses([{ ...mod, category: show.category }]).map((r) => [r.outletId, r.cause]), [['guardian', 'text-gap']]);
  assert.deepEqual(og.firstPassMisses([{ ...run(mk(true)), category: show.category }]).map((r) => [r.outletId, r.cause]), [['guardian', 'discovery-gap']]);
});

test('BRO-8479: a driver checkpoint before embargo + grace is not a first-pass miss; one days later still is', () => {
  const mk = (atMs) => ({ sha: 'eeee222244', at: iso(atMs), author: 'Tom Pryor', email: 'owner@example.com', subject: 'feat: gap-recovery driver checkpoint 5 - 5 accepted (BRO-7171 Stage 2)', files: [`${show.id}/guardian--x.json`], added: [] });
  const misses = (c) => og.firstPassMisses([{ ...og.gradeOpening({ show, files, commits: [c], gapResult, missingCited: 0, nowMs: closed }), category: show.category }]);
  assert.equal(misses(mk(embargo - 3.5 * 3600000)).length, 0);
  assert.equal(misses(mk(embargo + 2 * 3600000)).length, 0);
  assert.deepEqual(misses(mk(embargo + 30 * 3600000)).map((r) => [r.outletId, r.cause]), [['guardian', 'text-gap']]);
});

test('BRO-8545: the press-night log re-listing a driver checkpoint cannot bypass the pre-embargo grace (Ebony Scrooge thereviewshub)', () => {
  const sha = 'eeee222255';
  const subject = 'feat: gap-recovery driver checkpoint 5 - 5 accepted (BRO-7171 Stage 2)';
  const mk = (atMs) => ({ sha, at: iso(atMs), author: 'Tom Pryor', email: 'owner@example.com', subject, files: [`${show.id}/thereviewshub--unknown.json`], added: [] });
  const log = (atMs) => ({ manualActions: [{ at: iso(atMs), outletId: 'thereviewshub', source: `${sha.slice(0, 8)} ${subject}` }] });
  const misses = (atMs, withCommit = true) => og.firstPassMisses([{ ...og.gradeOpening({ show, files, commits: withCommit ? [mk(atMs)] : [], pressNight: log(atMs), gapResult, missingCited: 0, nowMs: closed }), category: show.category }]);
  // text landed 3.5h before embargo: no miss, with or without the commit in the call
  assert.equal(misses(embargo - 3.5 * 3600000).length, 0);
  assert.equal(misses(embargo - 3.5 * 3600000, false).length, 0);
  // commit absent from the list: a checkpoint days later is still a miss (not silently dropped)
  assert.deepEqual(misses(embargo + 30 * 3600000, false).map((r) => [r.outletId, r.cause]), [['thereviewshub', 'text-gap']]);
  // days later still a miss, counted once
  assert.deepEqual(misses(embargo + 30 * 3600000).map((r) => [r.outletId, r.cause]), [['thereviewshub', 'text-gap']]);
});

test('BRO-7145: a hand ingest that only re-adds an outlet already live (false alarm) is not hands; real finds still are', () => {
  // Desire Under the Elms 2026-11-19: Guardian live from the listing poller (text fetched) the day
  // before; a probe-driven ingest-urls dispatch added a stub that was later deleted.
  const T = embargo + 40 * 3600000;
  const ingest = (names, extraFiles = []) => ({ sha: 'ffff333344', at: iso(T), author: 'github-actions[bot]', email: 'github-actions[bot]@users.noreply.github.com',
    subject: `ingest-urls: 1 review(s) for ${show.id}`, files: [...names, ...extraFiles].map((n) => `${show.id}/${n}`), added: names.map((n) => `${show.id}/${n}`) });
  const run = (fs, c) => og.gradeOpening({ show, files: fs, commits: [c], gapResult, missingCited: 0, nowMs: closed });
  const live = { ...good(1), _file: `${show.id}/guardian--arifa-akbar.json`, outletId: 'guardian', ingestOrigin: 'automated', source: 'outlet-listing-poller',
    firstSeenAt: iso(T - 21 * 3600000), textFetchedAt: iso(T - 20 * 3600000) };
  const stubAdd = ingest(['guardian--unknown.json']);
  // added file since deleted: redundant
  const gone = run([...files, live], stubAdd);
  assert.notEqual(gone.verdict, 'needed-hands');
  assert.equal(gone.redundantHands.length, 1);
  assert.equal(gone.redundantHands[0].cause, 'false-alarm');
  assert.match(og.gradeLine(gone), /ran on its own\. A person also re-added guardian, already live, not counted\./);
  // added file kept as a duplicate OF the live review: redundant; duplicate of something else: hands
  const dup = (target) => ({ ...good(2), _file: `${show.id}/guardian--unknown.json`, outletId: 'guardian', duplicateOf: target, firstSeenAt: iso(T) });
  assert.notEqual(run([...files, live, dup('guardian--arifa-akbar.json')], stubAdd).verdict, 'needed-hands');
  assert.equal(run([...files, live, dup('guardian--someone-else.json')], stubAdd).verdict, 'needed-hands');
  // a hand-created duplicate of the live review is also redundant
  assert.notEqual(run([...files, live, { ...dup('guardian--arifa-akbar.json'), ingestOrigin: 'manual' }], stubAdd).verdict, 'needed-hands');
  // the ingest added a live second critic: real hands
  const second = { ...good(3), _file: `${show.id}/guardian--other.json`, outletId: 'guardian', firstSeenAt: iso(T) };
  assert.equal(run([...files, live, second], ingest(['guardian--other.json'])).verdict, 'needed-hands');
  // ...even after that second critic is renamed (added path gone, renamed file first seen at the commit)
  const renamed = { ...second, _file: `${show.id}/guardian--jane-doe.json` };
  assert.equal(run([...files, live, renamed], stubAdd).verdict, 'needed-hands');
  // a commit that also modified the live file carries a repair: hands
  assert.equal(run([...files, live], ingest(['guardian--unknown.json'], ['guardian--arifa-akbar.json'])).verdict, 'needed-hands');
  // earlier file only a stub at ingest time (text fetched after): hands
  assert.equal(run([...files, { ...live, textFetchedAt: iso(T + 3600000) }], stubAdd).verdict, 'needed-hands');
  // earlier file not the pipeline's own: hands
  assert.equal(run([...files, { ...live, ingestOrigin: 'manual' }], stubAdd).verdict, 'needed-hands');
  // margin edge: text fetched 1.9h before is too close, 2.1h is enough
  assert.equal(run([...files, { ...live, firstSeenAt: iso(T - 1.9 * 3600000), textFetchedAt: iso(T - 1.9 * 3600000) }], stubAdd).verdict, 'needed-hands');
  assert.notEqual(run([...files, { ...live, firstSeenAt: iso(T - 2.1 * 3600000), textFetchedAt: iso(T - 2.1 * 3600000) }], stubAdd).verdict, 'needed-hands');
  // earlier file not live (wrong production): hands
  assert.equal(run([...files, { ...live, wrongProduction: true }], stubAdd).verdict, 'needed-hands');
  // no earlier file for the outlet: hands
  assert.equal(run(files, stubAdd).verdict, 'needed-hands');
});

test('BRO-7145 review: the ingest run\'s own file (first seen minutes before its commit, then renamed) is not an earlier live review', () => {
  const ingest = { sha: 'ffff555566', at: iso(embargo + 40 * 3600000), author: 'github-actions[bot]', email: 'github-actions[bot]@users.noreply.github.com',
    subject: `ingest-urls: 1 review(s) for ${show.id}`, files: [`${show.id}/whatsonstage--unknown.json`], added: [`${show.id}/whatsonstage--unknown.json`] };
  const run = (fs) => og.gradeOpening({ show, files: fs, commits: [ingest], gapResult, missingCited: 0, nowMs: closed });
  const renamed = { ...good(4), _file: `${show.id}/whatsonstage--sarah-crompton.json`, outletId: 'whatsonstage', firstSeenAt: iso(embargo + 40 * 3600000 - 46000) };
  assert.equal(run([...files, renamed]).verdict, 'needed-hands');
  const handMade = { ...renamed, firstSeenAt: iso(embargo + 20 * 3600000), source: 'ingest-urls' };
  assert.equal(run([...files, handMade]).verdict, 'needed-hands');
});

test('BRO-8490: a text commit on a file first seen minutes earlier, or whose text automation fetched days before, is no first-pass miss', () => {
  const at = embargo + 30 * 3600000;
  const path = `${show.id}/british-theatre--x.json`;
  const driver = { sha: 'eeee222255', at: iso(at), author: 'Tom Pryor', email: 'owner@example.com', subject: 'feat: gap-recovery driver checkpoint 4 - 4 accepted (card Stage 2)', files: [path], added: [] };
  const hand = { ...driver, sha: 'eeee222266', author: 'github-actions[bot]', email: 'github-actions[bot]@users.noreply.github.com', subject: `ingest-urls: 6 review(s) for ${show.id}` };
  const btg = (o) => ({ ...good(1), _file: path, outletId: 'british-theatre', ingestOrigin: 'automated', source: 'outlet-listing-poller', contentTier: 'complete', ...o });
  const grade = (fs, c) => og.gradeOpening({ show, files: [...files, ...fs], commits: [c], gapResult, missingCited: 0, nowMs: closed });
  const misses = (fs, c = driver) => og.firstPassMisses([{ ...grade(fs, c), category: show.category }]).filter((r) => r.outletId === 'british-theatre');
  const fresh = btg({ firstSeenAt: iso(at - 8 * 60000), textFetchedAt: iso(at - 60000), fetchMethod: 'gap-recovery-refetch-free' });
  const old = btg({ firstSeenAt: iso(at - 50 * 3600000), textFetchedAt: iso(at - 48 * 3600000), fetchMethod: 'scrapingdog' });
  // Christmas Carol / Jack and the Beanstalk: seen 8 minutes before the driver's refetch
  assert.equal(misses([fresh]).length, 0);
  // Cloud 9: poller text fetched two days before a later ingest-urls (hand-path) commit
  assert.equal(misses([old], hand).length, 0);
  assert.equal(grade([old], hand).redundantHands.some((r) => r.cause === 'false-alarm'), true);
  // Real misses stay misses: text came through the recovery driver, an excerpt, an ingest-urls file, unknown timing, a rename
  assert.deepEqual(misses([{ ...old, textFetchedAt: iso(at - 60000), fetchMethod: 'gap-recovery-paid-fetch' }]).map((r) => r.cause), ['text-gap']);
  assert.deepEqual(misses([{ ...old, contentTier: 'excerpt' }]).map((r) => r.cause), ['text-gap']);
  assert.deepEqual(misses([{ ...old, source: 'ingest-urls' }]).map((r) => r.cause), ['text-gap']);
  assert.deepEqual(misses([{ ...old, fullText: '' }]).map((r) => r.cause), ['text-gap']);
  assert.deepEqual(misses([btg({ firstSeenAt: null, textFetchedAt: null })]).map((r) => r.cause), ['text-gap']);
  assert.deepEqual(misses([old], { ...hand, added: [path] }).map((r) => r.cause), ['discovery-gap']);
  // grace is for automated driver commits only: a hand commit on a fresh file stays a miss, as does a fresh excerpt
  assert.deepEqual(misses([fresh], { ...hand, author: 'Tom Pryor' }).map((r) => r.cause), ['text-gap']);
  assert.deepEqual(misses([{ ...fresh, contentTier: 'excerpt' }]).map((r) => r.cause), ['text-gap']);
  // a file first seen AFTER the commit is not "fresh"
  assert.deepEqual(misses([btg({ firstSeenAt: iso(at + 3600000), textFetchedAt: null })]).map((r) => r.cause), ['text-gap']);
});

test('BRO-8491: a review promoted without an origin stamp is judged by its source; a rejected non-review is no miss', () => {
  const at = embargo + 16 * 3600000;
  const path = `${show.id}/times-uk--clive-davis.json`;
  const driver = { sha: 'eeee444455', at: iso(at), author: 'Tom Pryor', email: 'owner@example.com', subject: 'feat: gap-recovery driver final - 1 accepted (card Stage 2)', files: [path], added: [] };
  const misses = (o) => og.firstPassMisses([{ ...og.gradeOpening({ show, files: [...files, { ...good(1), _file: path, outletId: 'times-uk', contentTier: 'complete', ingestOrigin: undefined, ...o }], commits: [driver], gapResult, missingCited: 0, nowMs: closed }), category: show.category }]).filter((r) => r.outletId === 'times-uk').map((r) => r.cause);
  // The King's Ransom: found 13:05, text landed 13:26
  assert.deepEqual(misses({ source: 'site-search', firstSeenAt: iso(at - 21 * 60000) }), []);
  assert.deepEqual(misses({ source: 'site-search', firstSeenAt: iso(at - 9 * 3600000) }), ['text-gap'], 'late text stays a miss');
  assert.deepEqual(misses({ source: 'submit-review-form', firstSeenAt: iso(at - 21 * 60000) }), ['text-gap'], 'unknown origin proves nothing');
  // Cloud 9: the recovered page was an interview the scorer rejected
  assert.deepEqual(misses({ source: 'site-search', firstSeenAt: iso(at - 9 * 3600000), rejectedBy: 'ensemble-scoreability-check', rejectionReason: 'not_a_review', originalScore: null, originalScoreNormalized: null }), []);
});

test('BRO-8510: a fresh stub the driver refetched, then renamed by the byline backfill, is no first-pass miss', () => {
  const at = embargo + 30 * 3600000;
  const stubPath = `${show.id}/a-youngish-perspective--unknown.json`;
  const driver = { sha: 'eeee333344', at: iso(at), author: 'Tom Pryor', email: 'owner@example.com', subject: 'feat: gap-recovery driver checkpoint 5 - 5 accepted (card Stage 2)', files: [stubPath], added: [] };
  const renamed = { ...good(1), _file: `${show.id}/a-youngish-perspective--lucy-holz.json`, outletId: 'a-youngish-perspective', ingestOrigin: 'automated', source: 'outlet-listing-poller', contentTier: 'complete',
    firstSeenAt: iso(at - 13 * 60000), textFetchedAt: iso(at - 60000), fetchMethod: 'gap-recovery-refetch-free', _renamedFrom: { file: stubPath, at: iso(at + 3600000) } };
  const misses = (f) => og.firstPassMisses([{ ...og.gradeOpening({ show, files: [...files, f], commits: [driver], gapResult, missingCited: 0, nowMs: closed }), category: show.category }]).filter((r) => r.outletId === 'a-youngish-perspective');
  assert.equal(misses(renamed).length, 0);
  // no rename stamp: the touched path is gone and nothing proves it was the same review
  assert.equal(misses({ ...renamed, _renamedFrom: undefined }).length, 1);
  // a split: the other file renamed from the same path was hand-made, so it is judged too
  const run = (extra) => og.firstPassMisses([{ ...og.gradeOpening({ show, files: [...files, renamed, extra], commits: [driver], gapResult, missingCited: 0, nowMs: closed }), category: show.category }]).filter((r) => r.outletId === 'a-youngish-perspective');
  assert.equal(run({ ...renamed, _file: `${show.id}/a-youngish-perspective--other.json`, ingestOrigin: 'manual' }).length, 1);
});

test('BRO-8215: recovery of an excluded review is not a first-pass miss', () => {
  const file = { _file: `${show.id}/thestage--paul-vale.json`, outletId: 'thestage', publishDate: '2025-11-24', wrongProduction: true, contentTier: 'invalid' };
  const commit = { sha: '18d44c4c', at: iso(embargo + 30 * 3600000), author: 'owner', email: 'owner@example.com', subject: 'feat: gap-recovery driver checkpoint 5 - 5 accepted', files: [file._file], added: [] };
  const misses = (fs, c = commit) => og.firstPassMisses([og.gradeOpening({ show, files: fs, commits: [c], nowMs: closed })]);
  assert.deepEqual(misses([file]), []);
  assert.equal(misses([{ ...file, wrongProduction: false, contentTier: 'excerpt' }]).length, 1);
  assert.equal(misses([]).length, 1, 'missing files do not prove exclusion');
  assert.equal(misses([file], { ...commit, files: [file._file, `${show.id}/thestage--other.json`] }).length, 1, 'unknown touched file may be a real recovery');
});

test('BRO-8215: excluded hand-created and modified files do not produce recurrence misses', () => {
  const f = { _file: `${show.id}/thestage--paul-vale.json`, outletId: 'thestage', wrongProduction: true, contentTier: 'invalid', ingestOrigin: 'manual', firstSeenAt: iso(embargo + 3600000) };
  const c = { sha: 'abc12345', at: iso(embargo + 3600000), author: 'owner', email: 'owner@example.com', subject: 'recover full text', files: [f._file], added: [] };
  const grade = og.gradeOpening({ show, files: [f], commits: [c], nowMs: closed });
  assert.ok(grade.signals.length >= 2, 'signals remain available for the grade');
  assert.deepEqual(og.firstPassMisses([grade]), []);
});

test('BRO-7821: a sweep re-adding a path the first pass filed and the collector renamed is no first-pass miss (Nero, thereviewshub)', () => {
  // The real review-texts sequence of 2026-11-08 for nero-off-west-end-2026, shifted onto this file's show.
  const bot = { author: 'github-actions[bot]', email: 'github-actions[bot]@users.noreply.github.com' };
  const unknown = `${show.id}/thereviewshub--unknown.json`;
  const named = `${show.id}/thereviewshub--maryam-philpott.json`;
  const t = (h) => iso(embargo + h * 3600000);
  const poller = { sha: '57e1e842aa', at: t(39.49), ...bot, subject: 'data: outlet listing poller (opening window) - stub discovery', files: [unknown], added: [unknown], deleted: [] };
  const rename = { sha: '2d47b9a9aa', at: t(39.56), ...bot, subject: 'chore: Checkpoint review texts (2 collected)', files: [named, unknown], added: [named], deleted: [unknown] };
  const sweep = { sha: '0dd29ddaaa', at: t(39.59), ...bot, subject: 'ingest: audit-aggregator-gap auto-ingested review-texts', files: [unknown], added: [unknown], deleted: [] };
  const drop = { sha: '4a46e8c3aa', at: t(39.6), ...bot, subject: 'ownership-gate: drop 1 URL re-creation(s) (0 cross-show + 1 same-show, stale-checkout race)', files: [unknown], added: [], deleted: [unknown] };
  const live = { ...good(9), _file: named, outletId: 'thereviewshub', firstSeenAt: t(39.46), ingestOrigin: 'automated', ingestOriginBy: 'source:outlet-listing-poller' };
  const run = (commits) => og.gradeOpening({ show, files: [good(1), live], commits, gapResult, missingCited: 0, nowMs: closed });
  assert.equal((run([poller, rename, sweep, drop]).sweepFinds || []).length, 0);
  // Without the first pass's own add, the same sweep commit is a real find.
  assert.equal((run([sweep]).sweepFinds || []).length, 1);
  // A stub the first pass added and that was then DELETED (not renamed) leaves the sweep's later add a real find.
  const removed = { ...rename, added: [], files: [unknown] };
  assert.equal((run([poller, removed, sweep]).sweepFinds || []).length, 1);
  // The re-added path still holding a DIFFERENT url of the outlet is a real find (Kilgallen cititour, 2026-12-07).
  const otherArticle = { ...good(8), _file: unknown, outletId: 'thereviewshub', url: 'https://www.thereviewshub.com/another-piece/' };
  const liveU = { ...live, url: 'https://www.thereviewshub.com/nero-southwark-playhouse-elephant-london/' };
  const runF = (fs) => og.gradeOpening({ show, files: [good(1), ...fs], commits: [poller, rename, sweep], gapResult, missingCited: 0, nowMs: closed });
  assert.equal((runF([liveU, otherArticle]).sweepFinds || []).length, 1);
  // ...and holding the SAME url as the renamed file is a re-creation.
  assert.equal((runF([liveU, { ...otherArticle, url: liveU.url }]).sweepFinds || []).length, 0);
  // The earlier add must be the first pass, not an earlier sweep commit.
  const earlierSweep = { ...poller, subject: 'ingest: audit-aggregator-gap auto-ingested review-texts' };
  assert.ok((run([earlierSweep, rename, sweep]).sweepFinds || []).some((f) => f.source.startsWith('0dd29dda')));
});

test('BRO-9286: the nightly corroborated-complete closer is automation, not hand work (The Conversation 2026-12-07)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../gap-close-corroborated.js', import.meta.url), 'utf8');
  const m = src.match(/message: `(data: close [^`]*corroborated-complete[^`]*)`/);
  assert.ok(m, 'closer commit message not found; update AUTOMATED_MAINTENANCE_SUBJECT');
  const subject = m[1].replace(/\$\{[^}]+\}/g, '6');
  assert.ok(og.isAutomatedMaintenanceCommit({ subject }), subject);
  assert.ok(!og.isAutomatedMaintenanceCommit({ subject: 'data: close the Guardian review by hand' }));
  const show = { id: 'the-conversation-off-broadway-2026', title: 'The Conversation', category: 'off-broadway', openingDate: '2026-12-07' };
  const emb = og.estimateEmbargoMs(show.openingDate, show.category);
  const at = new Date(emb + 48 * 3600000).toISOString();
  const c = { sha: 'b4a2e777aaaa', author: 'Tom Pryor', email: 'owner@example.com', at, subject, files: [`${show.id}/the-100-word-review--unknown.json`] };
  const g = og.gradeOpening({ show, files: [], commits: [c], nowMs: emb + 24 * 3600000 });
  assert.ok(!(g.signals || []).some((s) => s.kind === 'hand-commit'), JSON.stringify(g.signals));
  const hand = og.gradeOpening({ show, files: [], commits: [{ ...c, subject: 'fix: re-credit the 100 word review' }], nowMs: emb + 24 * 3600000 });
  assert.ok((hand.signals || []).some((s) => s.kind === 'hand-commit'), 'a person\'s commit must still count');
});

test('BRO-9286: a model-vote settler\'s approvedFixes entry is automation; a hand fix plan still counts', () => {
  const show = { id: 'jack-test-off-west-end-2026', title: 'Jack and The Beanstalk', category: 'off-west-end', openingDate: '2026-12-03' };
  const emb = og.estimateEmbargoMs(show.openingDate, show.category);
  const at = new Date(emb + 24 * 3600000).toISOString();
  const file = (by) => ({ _file: `${show.id}/south-london--michael-holland.json`, firstSeenAt: new Date(emb - 86400000).toISOString(), approvedFixes: [{ field: 'wrongProduction', newValue: true, at, by }] });
  const auto = og.gradeOpening({ show, files: [file('live-wrong-production-settler')], commits: [], nowMs: emb + 48 * 3600000 });
  assert.ok(!(auto.signals || []).some((s) => s.kind === 'approved-fix'), JSON.stringify(auto.signals));
  const hand = og.gradeOpening({ show, files: [file('fix-plan-2026-12-05')], commits: [], nowMs: emb + 48 * 3600000 });
  assert.ok((hand.signals || []).some((s) => s.kind === 'approved-fix'), 'a hand fix plan must still count');
});

// BRO-8618: Cirque Alice (Off-West End, opened 2026-12-15) was added to shows.json on 2026-12-20 at 15:53 UTC.
// Its first review file landed at 16:01; the sweep filed theatre-weekly at 16:33. No outlet path could have found
// a review for a show that was not in the pool, so that is the show's miss, not a theatre-weekly first-pass miss.
test('BRO-8618: finds that arrive with a late-added show are not per-outlet first-pass misses', () => {
  const ca = { id: 'cirque-alice-west-end-2026', title: 'Cirque Alice', category: 'off-west-end', openingDate: '2026-12-15' };
  const emb = og.estimateEmbargoMs(ca.openingDate, ca.category);
  const firstFile = Date.parse('2026-12-20T16:01:20Z');
  const BODY2 = 'A dazzling, precise and joyful circus evening on the South Bank. '.repeat(20);
  const f = (o, pd) => ({ _file: `${ca.id}/${o}--x.json`, outletId: o, publishDate: pd, firstSeenAt: '2026-12-20T16:00:00Z', fullText: BODY2, contentTier: 'complete' });
  const files = [f('theatre-weekly', '2026-12-15'), f('guardian', '2026-12-16'), f('telegraph', '2026-12-16'), f('thestage', '2026-12-16'), f('broadwayworld', '2026-12-17')];
  const sweep = { sha: '83ea04b4aa', at: '2026-12-20T16:33:01Z', author: 'github-actions[bot]', email: 'github-actions[bot]@users.noreply.github.com',
    subject: 'ingest: audit-aggregator-gap auto-ingested review-texts', files: [`${ca.id}/theatre-weekly--x.json`, `${ca.id}/broadwayworld--x.json`], added: [`${ca.id}/theatre-weekly--x.json`, `${ca.id}/broadwayworld--x.json`] };
  const now = Date.parse('2026-12-22T09:00:00Z');
  const run = (showFirstFileMs) => og.gradeOpening({ show: ca, files, commits: [sweep], showFirstFileMs, nowMs: now });
  const late = run(firstFile);
  assert.equal(late.showArrivedLateAt, '2026-12-20T16:01:20.000Z');
  assert.equal((late.sweepFinds || []).length, 2, 'finds stay visible on the grade');
  assert.deepEqual(og.firstPassMisses([late]).filter((r) => r.outletId === 'theatre-weekly'), []);
  // Unknown folder birth (or a show whose folder existed in time) keeps the per-outlet miss.
  assert.equal(og.firstPassMisses([run(null)]).filter((r) => r.outletId === 'theatre-weekly').length, 1);
  // A sweep find long after the show arrived (beyond the grace) is a real outlet miss again.
  const later = { ...sweep, sha: '99aa88bb77', at: '2026-12-21T12:00:00Z' };
  const g2 = og.gradeOpening({ show: ca, files, commits: [later], showFirstFileMs: firstFile, nowMs: now });
  assert.equal(og.firstPassMisses([g2]).filter((r) => r.outletId === 'theatre-weekly').length, 1);
  assert.equal(og.showArrivedLateAt({ files, show: ca, embargoMs: emb, firstFileMs: emb + 24 * 3600000 }), null, 'folder within 48h of embargo is not late');
});

test('BRO-8618: a small show whose few reviews came late (folder born with them) is not judged late', () => {
  const fr = { id: 'fringe-off-west-end-2026', title: 'Fringe', category: 'off-west-end', openingDate: '2026-12-01' };
  const emb = og.estimateEmbargoMs(fr.openingDate, fr.category);
  const firstFile = emb + 72 * 3600000;
  const mk = (o, pd) => ({ _file: `${fr.id}/${o}--x.json`, publishDate: pd });
  // published day 2-3, folder day 3: the first pass had days to read them, the outlets missed them
  assert.equal(og.showArrivedLateAt({ files: [mk('a', '2026-12-03'), mk('b', '2026-12-03'), mk('c', '2026-12-04')], show: fr, embargoMs: emb, firstFileMs: firstFile }), null);
  // only two early outlets: not enough to blame the show
  assert.equal(og.showArrivedLateAt({ files: [mk('a', '2026-12-01'), mk('b', '2026-12-01')], show: fr, embargoMs: emb, firstFileMs: emb + 120 * 3600000 }), null);
  // an earlier run's reviews (months before) never make a show look late
  assert.equal(og.showArrivedLateAt({ files: [mk('a', '2026-08-01'), mk('b', '2026-08-01'), mk('c', '2026-08-02')], show: fr, embargoMs: emb, firstFileMs: emb + 120 * 3600000 }), null);
});

test('BRO-8618 review: rejected files, renamed-in folders and text fixes never make a late-show exemption', () => {
  const ca = { id: 'cirque-alice-west-end-2026', title: 'Cirque Alice', category: 'off-west-end', openingDate: '2026-12-15' };
  const emb = og.estimateEmbargoMs(ca.openingDate, ca.category);
  const firstFile = Date.parse('2026-12-20T16:01:20Z');
  const f = (o, extra = {}) => ({ _file: `${ca.id}/${o}--x.json`, publishDate: '2026-12-16', firstSeenAt: '2026-12-20T16:00:00Z', ...extra });
  const args = (files) => ({ files, show: ca, embargoMs: emb, firstFileMs: firstFile });
  assert.equal(og.showArrivedLateAt(args([f('a'), f('b'), f('c')])), firstFile);
  // three other-production / invalid files are no evidence
  assert.equal(og.showArrivedLateAt(args([f('a', { wrongProduction: true }), f('b', { contentTier: 'invalid' }), f('c', { isNonReview: true }), f('d')])), null);
  // a show id rename: files first seen days before the folder existed were moved in
  assert.equal(og.showArrivedLateAt(args([f('a', { firstSeenAt: '2026-12-16T09:00:00Z' }), f('b'), f('c')])), null);
  assert.equal(og.showArrivedLateAt({ ...args([f('a'), f('b'), f('c')]), firstFileMs: NaN }), null);
  // a text fix (modified file) right after the late add stays a first-pass text miss
  const BODY3 = 'A dazzling, precise and joyful circus evening on the South Bank. '.repeat(20);
  const files = ['a', 'b', 'c', 'theatre-weekly'].map((o) => ({ ...f(o), outletId: o, fullText: BODY3, contentTier: 'complete' }));
  const fix = { sha: '1234abcd99', at: '2026-12-20T17:00:00Z', author: 'github-actions[bot]', email: 'github-actions[bot]@users.noreply.github.com',
    subject: 'feat: gap-recovery driver checkpoint 2 - 1 accepted (BRO-7171 Stage 2)', files: [`${ca.id}/theatre-weekly--x.json`], modified: [`${ca.id}/theatre-weekly--x.json`], added: [] };
  const g = og.gradeOpening({ show: ca, files, commits: [fix], showFirstFileMs: firstFile, nowMs: Date.parse('2026-12-22T09:00:00Z') });
  assert.ok(g.showArrivedLateAt);
  for (const s of [...(g.sweepFinds || []), ...g.signals]) if (s.cause === 'text-gap') assert.notEqual(s.showLate, true, JSON.stringify(s));
});

// BRO-8035: londontheatre1's four "first-pass misses", with the site's own post times and the real sweep times.
test('BRO-8035: a sweep find within one full-read slot of posting is not a first-pass miss; a 20h one is', () => {
  const cases = [
    ['the-lives-of-others-west-end-2026', 'west-end', '2026-10-29', '2026-11-02T00:07:49.000Z', '2026-11-02T20:36:11Z', '2026-11-02T20:39:54Z', 1],
    ['the-moth-off-west-end-2026', 'off-west-end', '2026-10-30', '2026-11-02T00:12:06.000Z', '2026-11-02T02:51:22Z', '2026-11-02T03:05:21Z', 0],
    ['the-bridge-off-west-end-2026', 'off-west-end', '2026-11-03', '2026-11-04T14:14:45.000Z', '2026-11-04T17:02:29Z', '2026-11-04T17:07:27Z', 0],
    ['dickens-christmas-off-west-end-2026', 'off-west-end', '2026-12-18', '2026-12-19T13:29:39.000Z', '2026-12-19T15:06:57Z', '2026-12-19T15:28:55Z', 0],
  ];
  const reads = og.firstPassOutletsOf([{ _file: 'other-show/londontheatre1--x.json', source: 'outlet-listing-poller' }]);
  const misses = ([id, category, openingDate, posted, seen, at], { outlets = reads, patch = {} } = {}) => {
    const path = `${id}/londontheatre1--x.json`;
    const file = { _file: path, outletId: 'londontheatre1', publishDate: posted.slice(0, 10), pagePublishedAt: posted, firstSeenAt: seen, contentTier: 'complete', fullText: 'A thoughtful and well acted evening at the theatre. '.repeat(30), ...patch };
    const c = { sha: 'da835254aa', at, author: 'github-actions[bot]', email: 'github-actions[bot]@users.noreply.github.com', subject: 'ingest: audit-aggregator-gap auto-ingested review-texts', files: [path], added: [path], deleted: [] };
    const g = og.gradeOpening({ show: { id, title: id, category, openingDate }, files: [file], commits: [c], firstPassOutlets: outlets, nowMs: Date.parse(at) + 14 * 86400000 });
    assert.equal((g.sweepFinds || []).length, 1, 'the find stays visible on the grade');
    return og.firstPassMisses([g]).length;
  };
  for (const c of cases) assert.equal(misses(c), c[6], c[0]);
  const dickens = cases[3];
  assert.equal(misses(dickens, { patch: { pagePublishedAt: undefined } }), 1, 'unknown post time still counts');
  assert.equal(misses(dickens, { patch: { pagePublishedAt: '2026-12-19T16:00:00Z' } }), 1, 'a post time after the find proves nothing');
  assert.equal(misses(dickens, { outlets: new Set(['timeout']) }), 1, 'an outlet the first pass never files from still counts');
  assert.equal(misses(dickens, { outlets: null }), 1);
});

// BRO-9419: two of guardian's four "first-pass misses", with the real file fields and commit times.
test('BRO-9419: a sweep find is no miss when the poller already had the article or the review was not out yet', () => {
  const text = 'A thoughtful and well acted evening at the theatre. '.repeat(30);
  const misses = (show, files, at, added) => {
    const c = { sha: '21a65df6aa', at, author: 'github-actions[bot]', email: 'github-actions[bot]@users.noreply.github.com', subject: 'ingest: audit-aggregator-gap auto-ingested review-texts', files: [added], added: [added], deleted: [] };
    const g = og.gradeOpening({ show, files, commits: [c], nowMs: Date.parse(at) + 14 * 86400000 });
    assert.equal((g.sweepFinds || []).length, 1, 'the find stays visible on the grade');
    return og.firstPassMisses([g]).length;
  };
  const gm = { id: 'global-majority-off-west-end-2026', title: 'Global Majority', category: 'off-west-end', openingDate: '2026-12-03' };
  const url = 'https://www.theguardian.com/stage/2026/dec/06/global-majority-bush-theatre-london';
  const swept = { _file: `${gm.id}/guardian--arifa-akbar.json`, outletId: 'guardian', criticName: 'Arifa Akbar', url, source: 'submit-review-form', publishDate: '2026-12-06', firstSeenAt: '2026-12-06T10:54:41.824Z', contentTier: 'complete', fullText: text };
  const polled = { ...swept, _file: `${gm.id}/guardian--unknown.json`, criticName: 'Unknown', source: 'outlet-listing-poller', firstSeenAt: '2026-12-06T10:45:40.690Z', duplicateOf: 'guardian--arifa-akbar.json' };
  const gmMisses = (files) => misses(gm, files, '2026-12-06T11:10:53.000Z', swept._file);
  assert.equal(gmMisses([swept, polled]), 0, 'the poller filed it nine minutes earlier');
  assert.equal(gmMisses([swept]), 1, 'no poller copy: a real miss');
  assert.equal(gmMisses([swept, { ...polled, firstSeenAt: '2026-12-06T10:58:00.000Z' }]), 1, 'the poller came second');
  assert.equal(gmMisses([swept, { ...polled, url: 'https://www.theguardian.com/stage/2026/dec/01/another-piece' }]), 1, 'another article');
  assert.equal(gmMisses([swept, { ...polled, wrongProduction: true }]), 1, 'a poller copy flagged as another production is no find');

  const lo = { id: 'the-lives-of-others-west-end-2026', title: 'The Lives of Others', category: 'west-end', openingDate: '2026-10-29' };
  const review = { _file: `${lo.id}/guardian--arifa-akbar.json`, _renamedFrom: { file: `${lo.id}/guardian--unknown.json` }, outletId: 'guardian', criticName: 'Arifa Akbar', source: 'submit-review-form',
    url: 'https://www.theguardian.com/stage/2026/nov/02/the-lives-of-others-review-keira-knightley-brings-star-power-to-robert-ickes-stasi-drama',
    urlCorrectedFrom: 'https://www.theguardian.com/film/the-lives-of-others', publishDate: '2026-11-02', firstSeenAt: '2026-11-02T00:32:22.395Z', contentTier: 'complete', fullText: text };
  const loMisses = (patch) => misses(lo, [{ ...review, ...patch }], '2026-10-31T20:57:36.000Z', `${lo.id}/guardian--unknown.json`);
  assert.equal(loMisses({}), 0, 'the review came out two days after the "find"');
  assert.equal(loMisses({ urlCorrectedFrom: undefined }), 1, 'a late date alone may just be a wrong date');
  assert.equal(loMisses({ publishDate: '2026-10-30' }), 1, 'already out when the sweep found it');
  assert.equal(loMisses({ firstSeenAt: '2026-11-04T00:32:22.395Z' }), 1, 'the real review was itself found late');
});
