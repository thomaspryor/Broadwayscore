import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const { returnEvidenceAt, matchesReturnProduction, reviewReturns } = createRequire(import.meta.url)('./return-evidence.js');

// Fictional observations. The research records and interview notes live outside git.
const sample = {
  id: 'winter', production: 'revival-a', vehicle: 'original', investors: 'ordinary',
  basis: 'cash', type: 'reported', published: '2022-01-15', period: '2021-12',
  pct: [80, 80], source: 'https://test.invalid/interview', attribution: 'producer',
};
const row = (id, data) => ({ ...sample, id, ...data });
const asOf = (rows, opts = {}) => returnEvidenceAt(rows, {
  production: sample.production, knownOn: '2026-12-01', ...opts,
});

test('backfilled reports use both the disclosure date and the period they cover', () => {
  const late = row('summer', { published: '2025-12-01', period: '2021-07', pct: [60, 60] });
  const two = Object.freeze([Object.freeze(late), Object.freeze(sample)]);
  assert.deepEqual(asOf(two, { knownOn: '2022-01-14' }), []);
  assert.deepEqual(asOf(two, { knownOn: '2022-01-15' })[0].history, [sample]);
  assert.equal(asOf(two, { through: '2021-07-30' }).length, 0);
  assert.equal(asOf(two, { through: '2021-07-31' })[0].latest.id, 'summer');
  for (const order of [two, [...two].reverse()]) {
    const [group] = asOf(order);
    assert.deepEqual(group.history.map(r => r.id), ['summer', 'winter']);
    assert.deepEqual(group.latest.pct, [80, 80]); // never 140
    assert.deepEqual(group.conflicts, []);
  }
});

test('an undated report is useful, but is not assigned the closing or publication day', () => {
  const post = row('later', { period: null, published: '2025-01-31', pct: [155, 155] });
  const [group] = asOf([post]);
  assert.equal(group.latest, null);
  assert.deepEqual(group.undated, [post]);
  assert.deepEqual(asOf([post], { knownOn: '2024-12-31' }), []);
  assert.deepEqual(asOf([post], { through: '2024-04-01' }), []);
});

test('a tour, credit, investor example and production in another market stay apart', () => {
  const credit = row('credit', { basis: 'including-credit', pct: [111, 111] });
  const solo = row('solo', { investors: 'one-unit', pct: [450, 450] });
  const tour = row('road', { vehicle: 'first-tour', type: 'recouped', pct: [100, null] });
  const licensed = row('rights', { vehicle: 'licensing', type: 'context', pct: null });
  const other = row('namesake', { production: 'revival-b', pct: [20, 40] });
  const groups = asOf([sample, credit, solo, tour, licensed, other]);
  assert.equal(groups.length, 5);
  assert.deepEqual(groups.find(g => g.vehicle === 'original' && g.investors === 'ordinary' && g.basis === 'cash').latest, sample);
  const trip = groups.find(g => g.vehicle === 'first-tour');
  assert.deepEqual(trip.latest.pct, [100, null]);
  assert.equal(groups.find(g => g.vehicle === 'licensing').latest, null);
  assert.equal(groups.find(g => g.vehicle === 'licensing').context.length, 1);
});

test('zero, reports, ranges, estimates and an explicitly open bound stay distinct', () => {
  const zero = row('zero', { period: '2020', pct: [0, 0] });
  const some = row('some', { period: '2021-11', pct: [55, 60] });
  const above = row('above', { period: '2021-12-10', pct: [60, null], type: 'above' });
  const lead = row('lead', { period: '2022-01-13', pct: [90, 95], type: 'estimate', attribution: 'tip' });
  const all = [some, lead, zero, above];
  assert.deepEqual(asOf(all, { through: '2020-12-31' })[0].latest.pct, [0, 0]);
  assert.deepEqual(asOf(all, { through: '2021-11-30' })[0].latest.pct, [55, 60]);
  assert.equal(asOf(all)[0].latest.type, 'above');
  assert.deepEqual(asOf(all)[0].estimates, [lead]);
  assert.equal(asOf([lead])[0].latest, null);
});

test('conflicts affect only their own series and cannot become a payout', () => {
  const lower = row('lower', { period: '2022-01-03', pct: [55, 70] });
  const valid = row('new', { vehicle: 'tour', pct: [50, 60] });
  const groups = asOf([valid, sample, lower]);
  assert.equal(groups.find(g => g.vehicle === 'tour').latest, valid);
  const bad = groups.find(g => g.vehicle === 'original');
  assert.equal(bad.latest, null);
  assert.deepEqual(bad.conflicts, [['winter', 'lower']]);
  assert.equal(asOf([row('bound', { type: 'above', period: '2021-05', pct: [80, null] }), sample])[0].latest, null);
  assert.equal(asOf([row('clash', { pct: [10, 12] }), sample])[0].latest, null);
});

test('a later statement of recoupment does not erase a larger return or imply a cap', () => {
  const profit = row('profit', { pct: [105, 105] });
  const full = row('full', { period: '2022-01-10', type: 'recouped', pct: [100, null] });
  const [g] = asOf([profit, full]);
  assert.equal(g.latest, full);
  assert.equal(g.strongestMinimum, profit);
  assert.deepEqual(g.conflicts, []);
});

test('a known day within a reported month cannot be ordered against the whole month', () => {
  const early = row('early', { period: '2021-12-02', pct: [75, 75] });
  const [g] = asOf([sample, early]);
  assert.equal(g.latest, null);
  assert.deepEqual(g.ambiguous, ['early', 'winter']);
  assert.deepEqual(g.conflicts, []);
});

test('production identity requires a checked ID, market and opening, even for identical titles', () => {
  const expected = { id: 'play-2013', category: 'broadway', openingDate: '2013-04-21' };
  assert.equal(matchesReturnProduction(expected, { ...expected, title: 'Play' }), true);
  for (const candidate of [null, {}, { ...expected, openingDate: '2013-11-21' },
    { ...expected, id: 'play-2022' }, { ...expected, category: 'west-end' }]) {
    assert.equal(matchesReturnProduction(expected, candidate), false);
  }
  assert.equal(matchesReturnProduction({}, {}), false);
  assert.equal(matchesReturnProduction(null, expected), false);
});

test('reject invalid dates, unsupported accounting, weak tips as facts and bad bounds', () => {
  for (const change of [
    { published: '2024-02-30' }, { published: '2024' }, { period: '2022-01-16' }, { period: '' },
    { pct: [10, 8] }, { pct: [null, 3] }, { pct: [NaN, 4] }, { pct: [-1, 0] },
    { pct: [Infinity, Infinity] }, { pct: [10, null] }, { pct: [90, 90], type: 'recouped' },
    { type: 'increment' }, { type: 'context' }, { type: 'above' }, { attribution: 'tip' },
    { basis: '' }, { basis: 'gross' }, { vehicle: ' ' }, { investors: null }, { source: '' },
  ]) assert.throws(() => asOf([row('bad', change)]), JSON.stringify(change));
  assert.throws(() => asOf([sample, sample]));
  assert.throws(() => asOf([sample], { knownOn: '2022' }));
  assert.throws(() => asOf([sample], { knownOn: '2022-12-31', through: '2023-01-01' }));
});

const play = { id: sample.production, slug: 'first', category: 'broadway', openingDate: '2021-03-01', closingDate: '2022-01-01' };
const second = { ...play, id: 'other', slug: 'second' };
const url = 'https://www.broadwayjournal.com/p/sample-first-article';
const first = { ...sample, investors: 'all', source: url, denominator: 'paid-capital' };
const current = { modelLastRun: '2026-11-30', modelInvestorMultiple: [0, .40, .65], notes: 'sensitive memo' };
const review = (observations, opts = {}) => reviewReturns({
  ledger: { schemaVersion: 1, observations, productions: [play] }, shows: [play, second],
  commercial: { first: current, second: { source: url } }, knownOn: '2026-12-01', ...opts,
});

test('compare an earlier report against the current projection without changing either or assuming a lifetime result', () => {
  const report = review([Object.freeze({ ...first, note: 'private words' })]);
  const [r] = report.results;
  assert.equal(r.latestCashId, first.id);
  assert.deepEqual(r.minimum, { id: first.id, pct: 80, exclusive: false });
  assert.deepEqual(r.trial, { asOf: current.modelLastRun, middlePct: 40, gapToMinimum: 40, aboveHigh: true });
  assert.deepEqual(current.modelInvestorMultiple, [0, .4, .65]);
  assert.doesNotMatch(JSON.stringify(report), /sensitive|private words|https:|modelInvestorMultiple/);
  assert.equal(review([first], { knownOn: '2022-12-31' }).results[0].trial, null);
  const later = { ...first, id: 'l', published: '2026-12-01', pct: [120, 120], period: '2022-10' };
  const after = review([first, later]).results[0];
  assert.equal(after.minimum.pct, 120);
  assert.equal(after.trial, null);
  assert.equal(review([first, later], { through: '2022-01-31' }).results[0].minimum.pct, 80);
});

test('a citation for a different show still leaves this production to review', () => {
  const cited = { notes: 'https://broadwayjournal.com/sample-first-article/?ref=source' };
  const status = opts => review([first], opts).results[0].journal;
  assert.deepEqual(status(), [{ id: first.id, status: 'other-show-only' }]);
  assert.equal(status({ commercial: { first: {} } })[0].status, 'unlinked');
  assert.equal(status({ commercial: { first: cited } })[0].status, 'linked');
  assert.deepEqual(status({ knownOn: '2022-01-14' }), []);
});

test('cash in a different scope is not a minimum, and a source without a period stays undated', () => {
  const evidence = [
    { ...first, id: 'post', period: null },
    { ...first, id: 'tour', vehicle: 'tour' },
    { ...first, id: 'sample', investors: 'one example' },
    { ...first, id: 'credit', basis: 'including-credit' },
    { ...first, id: 'recoup', basis: 'capital', type: 'recouped', pct: [100, null] },
    { ...first, id: 'guess', type: 'estimate', attribution: 'analyst' },
    { ...first, id: 'confidential', type: 'estimate', attribution: 'tip', source: 'internal' },
  ];
  const result = review(evidence).results[0];
  assert.equal(result.minimum, null);
  assert.equal(result.trial, null);
  assert.deepEqual(result.undatedCash, ['post']);
  assert.doesNotMatch(JSON.stringify(result), /confidential/);
  const higher = review([{ ...first, type: 'above', pct: [65, null] }]).results[0];
  assert.equal(higher.minimum.exclusive, true);
  assert.ok(higher.trial.aboveHigh);
});

test('overlapping dates, a lower later report or an unordered model interval require review', () => {
  const extra = { ...first, id: 'other', period: '2021-12-25', published: '2022-02-10' };
  const overlap = review([extra, first]).results[0];
  assert.equal(overlap.minimum, null);
  assert.equal(overlap.hold, 'overlap');
  const conflict = review([{ ...extra, period: '2022-01-20', pct: [75, 75] }, first]).results[0];
  assert.equal(conflict.trial, null);
  assert.equal(conflict.hold, 'conflict');
  for (const values of [[.2, .1, .8], [0, null, .8], [0], [-1, 0, 1]]) {
    assert.equal(review([first], { commercial: { first: { ...current, modelInvestorMultiple: values } } }).results[0].trial, null);
  }
});

test('unknown, changed and duplicate productions, wrong article scope and duplicate evidence fail closed', () => {
  for (const shows of [[], [{ ...play, openingDate: '2024-02-03' }], [{ ...play, slug: 'changed' }], [play, play], [play, { ...second, slug: play.slug }]]) {
    assert.throws(() => review([first], { shows }));
  }
  for (const observations of [
    [first, first], [{ ...first, production: second.id }], [{ ...first, slug: second.slug }],
    [{ ...first, source: 'not a public link' }], [{ ...first, type: 'recouped', pct: [100, null] }],
  ]) assert.throws(() => review(observations));
  assert.throws(() => review([], { ledger: { schemaVersion: 1, productions: [play, play], observations: [] } }));
});

test('match both identifiers the model writer can use and reject a conflicting entry', () => {
  for (const other of [{ ...second, id: play.slug }, { ...second, slug: play.id }]) {
    for (const shows of [[play, other], [other, play]]) assert.throws(() => review([first], { shows }));
  }
  for (const metadata of [
    { slug: second.slug }, { showId: second.id }, { openingDate: '2022-03-01' }, { category: 'west-end' },
  ]) {
    assert.throws(() => review([first], { commercial: { first: { ...current, ...metadata } } }));
  }
  const commercial = { first: { ...current, slug: play.slug, showId: play.id } };
  assert.equal(review([first], { commercial }).results[0].minimum.id, first.id);
});

test('a homepage, archive, IP address or index alone cannot attest to a distribution', () => {
  for (const source of [
    'https://test.invalid/', 'https://test.invalid/./', 'https://127.0.0.1/a',
    'https://broadwayjournal.com/archive', 'https://broadwayjournal.com/p/',
    'https://www.broadwayjournal.com/about', 'https://www.broadwayjournal.com/p/feed',
  ]) assert.throws(() => review([{ ...first, source }]));
  assert.equal(review([{ ...first, source: sample.source }]).results[0].minimum.id, first.id);
});

test('a reported floor uses original paid capital, even if someone also reported a share of a budget', () => {
  const budget = { ...first, id: 'budget', denominator: 'budget', pct: [95, 95] };
  const unknown = { ...first, id: 'unknown', denominator: 'unknown', pct: [110, 110] };
  assert.equal(review([budget, unknown]).results[0].minimum, null);
  const r = review([budget, first, unknown]).results[0];
  assert.equal(r.minimum.pct, 80);
  assert.equal(r.status, 'range-below-report');
  assert.deepEqual(r.report, { period: '2021-12', published: '2022-01-15', pct: [80, 80], attribution: 'producer' });
  assert.equal(r.status, review([unknown, budget, first]).results[0].status);
  for (const denominator of [null, undefined, 'notional']) assert.throws(() => review([{ ...first, denominator }]));
});

test('interpret the comparison as a one-sided check, never a forecast of the final outcome', () => {
  const status = (pct, type = 'reported') => review([{ ...first, pct, type }]).results[0].status;
  assert.equal(status([0, 0]), 'no-shortfall');
  assert.equal(status([1, 1]), 'low-below-report');
  assert.equal(status([40, 40]), 'low-below-report');
  assert.equal(status([40, null], 'above'), 'middle-below-report');
  assert.equal(status([65, 65]), 'middle-below-report');
  assert.equal(status([65, null], 'above'), 'range-below-report');
  assert.equal(review([{ ...first, period: null }]).results[0].status, 'undated');
  assert.equal(review([{ ...first, period: '2022-01-09' }]).results[0].report.period, '2022-01-09');
  assert.equal(review([first], {through: '2022-01-10'}).results[0].status, 'no-dated-model');
  assert.equal(review([{ ...first, type: 'estimate' }]).results[0].status, 'no-comparable-report');
});

test('a second report of zero refreshes the evidence date without assuming the final return is zero', () => {
  const a = { ...first, id: 'early', period: '2021-11-04', pct: [0, 0] };
  const b = { ...first, id: 'later', period: '2021-12-01', pct: [0, 0] };
  const r = review([b, a]).results[0];
  assert.equal(r.latestCashId, 'later');
  assert.equal(r.minimum.id, 'later');
  assert.equal(r.report.period, '2021-12-01');
  assert.equal(r.trial.middlePct, 40);
});

test('private leads have their own count and can never supply a cash amount or a citation', () => {
  const tip = { ...first, id: 'private', attribution: 'tip', type: 'estimate', pct: [200, 210], source: 'sensitive' };
  const r = review([tip, first]).results[0];
  assert.equal(r.privateLeads, 1);
  assert.equal(r.minimum.pct, 80);
  assert.equal(r.journal.length, 1);
  assert.doesNotMatch(JSON.stringify(r), /sensitive|"private"|200|210/);
  assert.equal(review([tip], { knownOn: '2021-05-01' }).results[0].privateLeads, 0);
  assert.throws(() => review([{ ...tip, type: 'reported' }]));
});

test('validate the full versioned input and redact malformed and out-of-scope rows', () => {
  for (const schemaVersion of [null, undefined, 0, 2, '1']) {
    assert.throws(() => review([], { ledger: { schemaVersion, productions: [play], observations: [first] } }));
  }
  for (const item of [
    { published: '2027-02-25', period: '2027-02-30' }, { source: 'https://example.invalid/some path' },
    { source: 'https://example.invalid/path\nprivate' }, { source: 'https://example.invalid/notes?secret=1' },
    { source: 'https://example.invalid/#fragment' }, { source: 'https://./' }, { id: 'x.private' },
    { vehicle: 'personal' }, { investors: 'anonymous' }, { vehicle: 'original', period: '2018-07' },
  ]) assert.throws(() => review([{ ...first, ...item }]), e => !/private|https:|secret/.test(e.message));
});

test('an uncertain higher report blocks use of an earlier lower bound as the latest result', () => {
  const a = { ...first, id: 'a', period: '2021-12-06', pct: [35, 45] };
  const b = { ...first, id: 'b', period: '2021-12', pct: [90, 100] };
  const r = review([a, b]).results[0];
  assert.equal(r.status, 'overlap');
  assert.equal(r.trial, null);
  assert.equal(r.report, null);
  assert.equal(r.minimum, null);
});

test('CLI documents the local catalog and redacts malformed and oversized input', () => {
  const file = fileURLToPath(new URL('../report-return-evidence.js', import.meta.url));
  const check = (input, args) => spawnSync(process.execPath, [file, ...args], {
    input, encoding: 'utf8', env: {}, timeout: 10000,
  });
  const help = check('sensitive', ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--known-on/);
  assert.match(help.stdout, /Private research.*shows\.json.*commercial\.json/);
  const known = '--known-on=2026-12-21';
  for (const [input, args] of [
    ['private words', [known]], ['sensitive', [known, known]], ['sensitive', ['--file=ignored']],
    [Buffer.from([0xff, 0xfe]), [known]], ['{"private":"' + 'x'.repeat(2 * 1024 * 1024) + '"}', [known]],
  ]) {
    const result = check(input, args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Return check stopped\./);
    assert.doesNotMatch(result.stderr, /sensitive|private|ignored|SyntaxError/);
  }
});
