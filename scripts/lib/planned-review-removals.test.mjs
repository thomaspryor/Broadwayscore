import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// review-guards.js builds lookups from shows.json: never the live one.
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([{ id: 'other-2020', title: 'Other', openingDate: '2020-01-01' }]));
const { plannedRemovals, loadPlannedRemovals, reviewUrlBefore, REBUILD_LAG_MS } = require('./planned-review-removals.js');
const { reviewLosses, reviewKeysByShow } = require('./baseline-review-drops.js');

const AT = '2026-12-27T13:53:59.094Z';
const ran = (ms) => new Date(Date.parse(AT) + ms).toISOString();
const url = (n) => `https://x.test/r${n}`;
/** One plan action and the address its result carries. */
const hide = (show, n, over = {}) => [{ type: 'review-field-edit', file: `${show}/${n}.json`, field: 'wrongProduction', newValue: true, ...over }, url(n)];
const del = (show, n) => [{ type: 'review-file-op', operation: 'delete', sourcePath: `${show}/${n}.json` }, url(n)];
const move = (show, n, to, operation = 'move') => [{ type: 'review-file-op', operation, sourcePath: `${show}/${n}.json`, destPath: `${to}/${n}.json` }, url(n)];
const plan = (acts, over = {}) => ({
  status: 'applied', executedAt: ran(3600e3), plan: { actions: acts.map(([a]) => a) }, results: acts.map(([a, reviewUrl]) => ({ action: a.type, ok: true, reviewUrl })), ...over,
});
const range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);
const filed = (showId, a, b) => range(a, b).map((n) => ({ showId, url: url(n) }));
const flagged = (now, was, ...plans) => {
  const shows = [...new Set([...now, ...was].map((r) => r.showId))].map((id) => ({ id, title: id }));
  const perShowReviews = was.reduce((a, r) => ({ ...a, [r.showId]: (a[r.showId] || 0) + 1 }), {});
  return reviewLosses(shows, now, { totalReviews: was.length, perShowReviews, perShowReviewKeys: reviewKeysByShow(was) }, plannedRemovals(plans, AT)).shows.map((s) => s.id);
};

test('BRO-9829: the two shows of the 2026-12-28 alarm lost nothing, and fire without the plans', () => {
  // Family panto: five reviews moved to the adults-only page, one second copy deleted, two other towns' hidden.
  const was = [...filed('family', 0, 13), ...filed('adults', 5, 6), ...filed('adults', 100, 103)];
  const now = [...filed('family', 8, 13), ...filed('adults', 0, 6), ...filed('adults', 100, 103)];
  const pantos = plan([...range(0, 5).map((n) => move('family', n, 'adults')), del('family', 5), hide('family', 6), hide('family', 7)]);
  assert.deepEqual(flagged(now, was, pantos), []);
  assert.deepEqual(flagged(now, was), ['family']);
  const carol = plan(range(0, 3).map((n) => hide('carol', n)));
  assert.deepEqual(flagged([], filed('carol', 0, 3), carol), []);
  assert.deepEqual(flagged([], filed('carol', 0, 3)), ['carol']);
});

test('removing copies that were never on the site excuses none of the reviews really lost', () => {
  assert.deepEqual(flagged([], filed('s', 0, 10), plan(range(50, 60).map((n) => del('s', n)))), ['s']);
});

test('a page that loses more than the plans took away still fires', () => {
  assert.deepEqual(flagged([], filed('s', 0, 25), plan(range(0, 3).map((n) => hide('s', n)))), ['s']);
});

test('hiding the copy on one page does not excuse losing the copy on another', () => {
  assert.deepEqual(flagged([], [...filed('a', 0, 5), ...filed('b', 0, 5)], plan(range(0, 5).map((n) => hide('a', n)))), ['b']);
});

test('a moved review counts while its new page shows it or a plan hid it there; one that arrived nowhere is lost', () => {
  const moves = range(0, 10).map((n) => move('a', n, 'b'));
  assert.deepEqual(flagged(filed('b', 0, 10), filed('a', 0, 10), plan(moves)), []);
  assert.deepEqual(flagged(filed('b', 50, 60), filed('a', 0, 10), plan(moves)), ['a']);
  assert.deepEqual(flagged(filed('b', 50, 60), filed('a', 0, 10), plan([...moves, ...range(0, 10).map((n) => hide('b', n))])), []);
});

test('a move excuses that review only, never the other page in return', () => {
  const both = [...filed('a', 0, 10), ...filed('b', 0, 10)];
  assert.deepEqual(flagged(filed('a', 0, 10), both, plan([move('a', 99, 'b')])), ['b']);
});

test('a returning show that lists its earlier run\'s reviews is excused when the plan hid them on that run', () => {
  const shows = [{ id: 'first', title: 'Springsteen' }, { id: 'back', title: 'Springsteen', priorRuns: [{ id: 'first' }] }, { id: 'other', title: 'Other' }];
  const was = ['first', 'back', 'other'].flatMap((id) => filed(id, 0, 25));
  const base = { totalReviews: 75, perShowReviews: { first: 25, back: 25, other: 25 }, perShowReviewKeys: reviewKeysByShow(was) };
  const planned = plannedRemovals([plan(range(0, 25).map((n) => hide('first', n)))], AT);
  assert.deepEqual(reviewLosses(shows, [], base, planned).shows.map((s) => s.id), ['other']);
});

test('clearing one flag leaves the review hidden by another', () => {
  const acts = range(0, 5).flatMap((n) => [hide('s', n), hide('s', n, { field: 'wrongShow', newValue: false })]);
  assert.deepEqual(flagged([], filed('s', 0, 5), plan(acts)), []);
});

test('a hide a later plan undid no longer counts, whatever order the plans are read in', () => {
  const hid = plan(range(0, 5).map((n) => hide('s', n)));
  const undid = plan(range(0, 5).map((n) => hide('s', n, { newValue: false })), { executedAt: ran(7200e3) });
  assert.deepEqual(flagged([], filed('s', 0, 5), hid), []);
  assert.deepEqual(flagged([], filed('s', 0, 5), undid, hid), ['s']);
});

test('only actions a finished plan reports as done, with an address, count', () => {
  const acts = [hide('s', 1), hide('s', 2)];
  const n = (over) => plannedRemovals([plan(acts, over)], AT).hidden.size;
  const results = plan(acts).results;
  assert.equal(n(), 2);
  assert.equal(n({ status: 'partial', results: [results[0], { ...results[1], ok: false }] }), 1);
  assert.equal(n({ results: results.map(({ reviewUrl, ...r }) => r) }), 0);
  assert.equal(n({ results: results.map((r) => ({ ...r, action: 'add-show' })) }), 0);
  for (const over of [{ status: 'pending' }, { results: [] }, { executedAt: undefined }]) assert.equal(n(over), 0);
});

test('other edits and a rename inside one show take nothing off the page', () => {
  const p = plannedRemovals([plan([hide('s', 1, { field: 'criticName', newValue: 'A' }), hide('s', 2, { field: 'wrongProductionManualClear' }), move('s', 3, 's', 'rename')]), null], AT);
  assert.deepEqual([p.hidden.size, p.moved.size], [0, 0]);
});

test('a plan counts from one rebuild before the baseline, not earlier; an undated baseline excuses nothing', () => {
  const at = (ms, base = AT) => plannedRemovals([plan([hide('s', 1)], { executedAt: ran(ms) })], base).hidden.size;
  assert.deepEqual([at(-REBUILD_LAG_MS), at(-REBUILD_LAG_MS - 1)], [1, 0]);
  for (const none of [null, '', 'x']) assert.equal(at(0, none), 0);
});

test('the address is read before the action runs, for the actions that need it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plans-'));
  const write = (rel, v) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), typeof v === 'string' ? v : JSON.stringify(v)); };
  try {
    write('texts/s/1.json', { url: url(1) });
    write('texts/s/3.json', '{');
    // Renamed by the collector after the plan was written (the byline was learned).
    write('texts/s/thestage--a-critic.json', { url: url(9), _renamedFrom: { file: 's/thestage--unknown.json', url: url(9) } });
    // A second copy, and one that was hidden before the plan: neither takes a review off the page.
    write('texts/t/a--unknown.json', { url: url(7) });
    write('texts/t/a--critic.json', { url: url(7) });
    write('texts/t/b.json', { url: url(8), wrongShow: true });
    write('texts/t/c--1.json', { url: url(6) });
    write('texts/t/c--2.json', { url: url(6), duplicateOf: 'c--1.json' });
    write('outside.json', { url: url(5) });
    const read = ([a]) => reviewUrlBefore(path.join(dir, 'texts'), a);
    assert.deepEqual([read(hide('s', 1)), read(del('s', 1)), read(move('s', 1, 'b')), read(hide('s', 'thestage--unknown'))], [url(1), url(1), url(1), url(9)]);
    assert.deepEqual([read(del('t', 'a--unknown')), read(del('t', 'b')), read(hide('t', 'b', { field: 'wrongShow', newValue: false })), read(hide('t', 'c--1')), read(del('t', 'c--2'))], [undefined, undefined, url(8), url(6), undefined]);
    assert.equal(read([{ type: 'review-field-edit', field: 'wrongShow', newValue: true, file: { toString: null } }]), undefined);
    assert.deepEqual([read(hide('s', 1, { field: 'criticName' })), read(del('s', 2)), read(del('s', 3)), read(del('..', 'outside')), read([{ type: 'run-script' }])], Array(5).fill(undefined));
    write('plans/a.json', plan([hide('s', 1)]));
    write('plans/b.json', '{');
    assert.equal(loadPlannedRemovals(AT, path.join(dir, 'plans')).hidden.size, 1);
    assert.equal(loadPlannedRemovals(AT, path.join(dir, 'none')).hidden.size, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the executor puts that address on the result', () => {
  // The CLI runs its plan on require, so this pins the wiring; the function itself is tested above.
  const src = fs.readFileSync(new URL('../execute-approved-fix.js', import.meta.url), 'utf8');
  const before = src.indexOf(').reviewUrlBefore(');
  assert.ok(before > 0 && before < src.indexOf('switch (action.type) {', before));
  assert.match(src, /results\.push\(\{[^\n]*\{ reviewUrl \}/);
});

test('BRO-9829: a review with no web address is excused by the plan that hid it on that page, and by nothing else', () => {
  // The Robber Bridegroom (1976), 2026-12-29: five print notices of the 2016 Off-Broadway run were hidden and none had a url.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plans-'));
  const print = (showId, n) => ({ showId, outletId: `paper-${n}`, criticName: `Critic ${n}`, url: null });
  try {
    for (const n of range(0, 5)) { fs.mkdirSync(path.join(dir, 'old'), { recursive: true }); fs.writeFileSync(path.join(dir, 'old', `${n}.json`), JSON.stringify(print('old', n))); }
    const through = (acts) => plan(acts.map(([a]) => [a, reviewUrlBefore(dir, a)]));
    const was = range(0, 5).map((n) => print('old', n));
    assert.deepEqual(flagged([], was, through(range(0, 5).map((n) => hide('old', n)))), []);
    assert.deepEqual(flagged([], was), ['old']);
    // The same critics on another run were not hidden there: losing those is still a loss.
    const both = [...was, ...range(0, 5).map((n) => print('new', n))];
    assert.deepEqual(flagged([], both, through(range(0, 5).map((n) => hide('old', n)))), ['new']);
    // Moved: excused while the new page shows them, under the new page's name.
    const moves = through(range(0, 5).map((n) => move('old', n, 'new')));
    assert.deepEqual(flagged(range(0, 5).map((n) => print('new', n)), was, moves), []);
    assert.deepEqual(flagged([print('new', 9)], was, moves), ['old']);
    assert.equal(reviewUrlBefore(dir, move('old', 1, 'new')[0]), 'no-address:old|paper-1|critic1');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('BRO-9844: a review its own file says was taken off by a card or a vote is not lost; a rule or a blank flag is no reason', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'decided-'));
  try {
    const wrong = (why) => ({ wrongProduction: true, wrongProductionReason: why });
    const vote = (over = {}) => ({ wrongShow: true, rejectionReason: 'wrong_show', rejectedBy: 'ensemble-scoreability-check', rejectionAgreeCount: 3, rejectedAt: ran(3600e3), ...over });
    // [page, reviews before, what each file says now, does the alarm name it]. Fosse is a real past case; the reasons are real ones.
    const cases = [
      ['fosse-1999', 4, () => wrong('BRO-5420: daily-mail 2000-02-09 review of a London production'), false],
      ['names-a-card', 5, () => wrong('BRO-8555: review of the November 2024 Irish Rep run'), false],
      ['voted-off', 4, () => vote(), false],
      ['no-byline', 4, () => vote(), false],
      ['not-a-review', 4, () => ({ isNonReview: true, isNonReviewReason: 'BRO-10082 model vote: not a review of this show' }), false],
      ['cleared-then-hidden-by-a-guard', 5, () => ({ ...wrong('BRO-1: other run'), wrongProductionManualClear: true, wrongShow: true, wrongShowReason: 'Write guard: x' }), true],
      ['guard', 5, () => ({ wrongProduction: true, wrongProductionNote: 'Date guard: review 2016-03-13 is 14266d after 1977-02-13' }), true],
      ['guard-naming-a-card', 5, () => ({ wrongShow: true, wrongShowReason: 'Write guard (BRO-4383): fullText never names it' }), true],
      ['guard-note-opening-with-a-card', 5, () => ({ wrongShow: true, wrongShowNote: 'BRO-9342: belongs to other-show-2026' }), true],
      ['put-back-by-hand', 5, () => ({ ...wrong('BRO-4599: cleared; reviews this run'), wrongProductionManualClear: true }), true],
      ['fetch-failed', 5, () => vote({ wrongShow: undefined, rejectionReason: 'garbage_text' }), true],
      ['error-page', 5, () => vote({ wrongShow: undefined, isNonReview: true, rejectionReason: 'not_a_review' }), true],
      ['vote-on-something-else', 5, () => vote({ wrongShow: undefined, wrongProduction: true, wrongProductionNote: 'Date guard: x' }), true],
      ['old-card-reason-under-a-new-guard-flag', 5, () => ({ ...wrong('BRO-1: other run'), wrongProductionNote: 'Date guard: x' }), true],
      ['reason-says-cleared', 5, () => wrong('BRO-4599: cleared; reviews this run'), true],
      ['one-model', 5, () => vote({ rejectionAgreeCount: 1 }), true],
      ['vote-older-than-the-baseline', 5, () => vote({ rejectedAt: ran(-7 * 86400e3) }), true],
      ['no-reason', 5, () => ({ wrongProduction: true }), true],
      ['reason-left-after-the-flag-was-cleared', 5, () => ({ wrongProduction: false, wrongProductionReason: 'BRO-1: old' }), true],
      ['still-filed-and-not-hidden', 5, () => ({}), true],
      ['files-gone', 5, () => null, true],
      ['one-of-five-decided', 5, (n) => (n === 0 ? wrong('BRO-1: other run') : {}), true],
    ];
    const was = [];
    for (const [show, count, says] of cases) {
      fs.mkdirSync(path.join(root, show));
      for (const n of range(0, count)) {
        // Fosse's four were print notices with no web address: named by show, outlet and critic.
        const who = show === 'fosse-1999' ? { outletId: `paper${n}`, criticName: 'A. Critic' } : { url: url(`${show}${n}`) };
        // A review nobody signed: the page has no critic, its file says "Unknown" (The Heart, 2026-10-10).
        const page = show === 'no-byline' ? { outletId: `paper${n}`, criticName: null } : who;
        was.push({ showId: show, ...page });
        const rec = says(n);
        if (rec) fs.writeFileSync(path.join(root, show, `${n}.json`), JSON.stringify({ ...page, ...(page.criticName === null ? { criticName: 'Unknown' } : {}), ...rec }));
      }
    }
    const shows = cases.map(([id]) => ({ id, title: id }));
    const files = { reviewTextsDir: root, shows };
    const base = { totalReviews: 0, perShowReviews: Object.fromEntries(cases.map(([id, n]) => [id, n])), perShowReviewKeys: reviewKeysByShow(was) };
    const named = (planned) => reviewLosses(shows, [], base, planned).shows.map((s) => s.id).sort();
    assert.deepEqual(named(loadPlannedRemovals(AT, path.join(root, 'none'), files)), cases.filter((c) => c[3]).map((c) => c[0]).sort());
    assert.deepEqual(named(loadPlannedRemovals(AT, path.join(root, 'none'))), cases.map((c) => c[0]).sort());
    // A second copy nobody hid means the review should still be on the page.
    const key = require('./review-key.js').reviewKey(url('voted-off0'));
    const decided = () => loadPlannedRemovals(AT, path.join(root, 'none'), files).onFile('voted-off', key);
    assert.equal(decided(), true);
    for (const copy of [{}, { duplicateOf: '0.json' }, { wrongProduction: true }]) {
      fs.writeFileSync(path.join(root, 'voted-off', 'copy.json'), JSON.stringify({ url: url('voted-off0'), ...copy }));
      assert.equal(decided(), false);
    }
    assert.equal(loadPlannedRemovals(AT, path.join(root, 'none'), { reviewTextsDir: root, shows: [] }).onFile('fosse-1999', key), undefined);
    // Decisions that go wrong in bulk still fire: the floor on the total excuses nothing.
    const { total } = reviewLosses(shows, [], { ...base, totalReviews: was.length }, loadPlannedRemovals(AT, path.join(root, 'none'), files));
    assert.deepEqual(total, { was: was.length, now: 0 });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('BRO-9844: both callers hand over the review files, or decisions written there excuse nothing', () => {
  const src = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  for (const f of ['health-check.js', 'validate-data.js']) {
    const calls = src(f).match(/loadPlannedRemovals\(baseline[^;]*/g) || [];
    assert.equal(calls.length, 1, f);
    assert.match(calls[0], /loadPlannedRemovals\(baseline\.updatedAt, \w+, \{ reviewTextsDir: (REVIEW_TEXTS_ROOT|path\.join\(DATA_DIR, 'review-texts'\)), shows/, f);
  }
});

test('BRO-9844: the show\'s own copy of a review speaks before the earlier run\'s', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'decided-'));
  try {
    const shows = [{ id: 'back', title: 'Back', priorRuns: [{ id: 'first' }] }, { id: 'first', title: 'First' }];
    for (const s of shows) fs.mkdirSync(path.join(root, s.id));
    const write = (show, n, rec) => fs.writeFileSync(path.join(root, show, `${n}.json`), JSON.stringify({ url: url(n), ...rec }));
    const off = { wrongProduction: true, wrongProductionReason: 'BRO-1: reviews another run' };
    const was = filed('back', 0, 5);
    const base = { totalReviews: 0, perShowReviews: { back: 5 }, perShowReviewKeys: reviewKeysByShow(was) };
    const named = () => reviewLosses(shows, [], base, loadPlannedRemovals(AT, path.join(root, 'none'), { reviewTextsDir: root, shows })).shows.map((s) => s.id);
    range(0, 5).forEach((n) => write('first', n, off));
    assert.deepEqual(named(), []); // filed only with the earlier run, taken off there
    range(0, 5).forEach((n) => write('back', n, {}));
    assert.deepEqual(named(), ['back']); // the right copy is here, nobody hid it, and it is gone
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
