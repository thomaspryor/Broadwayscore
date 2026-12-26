// BRO-10010. Manual one-week recovery must never alter another show or week.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { findShortHistoryWeeks, findUnstoredRunWeeks, toHistoryEntry, weekTotalMismatch } =
  require('./parse-playbill-grosses');
const {
  previewCandidates, stageLeadingPreviews, parsePreviewRequest, previewDigest, savePreviews,
} = require('./grosses-preview-starts');

// A run can be missing its *start*. It has no earlier observation to trigger
// the short-hole check, and already has a later row, so isn't an unstored run.
const springWeek = '2026-04-05';
const springNow = Date.parse('2026-06-20');
function springCase() {
  const other = { slug: 'prior', category: 'broadway', title: 'Hamilton', venue: 'Richard Rodgers Theatre',
    previewsStartDate: '2015-07-13', openingDate: '2015-08-06' };
  const opening = { slug: 'new', category: 'broadway', title: 'New Play', venue: 'Gershwin Theatre',
    previewsStartDate: '2026-03-27', openingDate: '2026-04-09' };
  const prior = { gross: 2541403, capacity: 97.56, attendance: 10334, atp: 245.93, performances: 8 };
  const history = { _meta: { lastUpdated: 'old' }, weeks: {
    '2026-03-29': { prior }, [springWeek]: { prior },
    '2026-04-12': { prior, new: { gross: 870000, performances: 8 } },
  }};
  const row = { show: 'New Play', theater: 'Gershwin Theatre', gross: 700000,
    perfs: 0, previews: 7, performances: 7, atp: 100, capacityPct: 80,
    attendance: 7000, seatsInTheatre: 1250, seatsOffered: 8750 };
  const parsedPage = { weekEnding: springWeek, weekTotalGross: 3241402.9,
    rows: [{ ...prior, show: 'Hamilton', theater: other.venue, capacityPct: prior.capacity }, row] };
  const shows = [other, opening];
  const match = title => shows.find(s => s.title === title)?.slug ?? null;
  return { history, shows, parsedPage, match, row };
}

test('leading previews are bounded by explicit dates and the first recorded week', () => {
  const { history, shows } = springCase();
  assert.deepEqual(findShortHistoryWeeks(history), []);
  assert.deepEqual(findUnstoredRunWeeks(history, shows, springNow), []);
  assert.deepEqual(previewCandidates(history, shows, springWeek, springNow), ['new']);
  assert.deepEqual(previewCandidates(history, shows, '2026-03-29', springNow), []);
  for (const change of [{ category: 'off-broadway' }, { previewsStartDate: null },
    { previewsStartDate: '2026-02-30' }, { previewsStartDate: '2026-03-02' },
    { openingDate: '2026-03-30' }, { closingDate: '2026-04-02' }]) {
    assert.deepEqual(previewCandidates(history, [shows[0], { ...shows[1], ...change }], springWeek, springNow), []);
  }
  assert.deepEqual(previewCandidates(history, shows, springWeek, Date.parse('2026-04-01')), []);
  delete history.weeks['2026-04-12'].new;
  assert.deepEqual(previewCandidates(history, shows, springWeek, springNow), []);
});

test('leading inventory leaves ambiguous, already checked and noncanonical weeks alone', () => {
  for (const unsafe of [
    ({ history, shows }) => {
      shows[1].id = 'new-id';
      history.weeks['2026-04-12']['new-id'] = { gross: -1 };
    },
    ({ shows }) => { shows[1].id = 'new-id'; shows.push({ id: 'new-id', slug: 'another' }); },
    ({ history }) => { history.weeks['2026-04-11'] = {}; },
    ({ history }) => { history.weeks['2026-03-29'].new = { gross: 100 }; },
    ({ history }) => { history.weeks['2026-04-12'].new.gross = 0; },
    ({ shows }) => { shows.push({ slug: 'new', title: 'Unrelated production' }); },
    ({ history }) => { history.weeks['2026-04-06'] = {}; },
    ({ history }) => { history._meta = { weekTotals: { [springWeek]: { gross: null, tableGross: 100 } } }; },
    ({ history }) => { history._unplacedRows = { [springWeek]: { unknown: {} } }; },
    ({ history }) => { delete history.weeks[springWeek]; },
    ({ shows }) => { shows.push({ ...shows[1], slug: 'other-run' }); },
    ({ history, shows }) => { shows[1].id = 'alt'; history.weeks[springWeek].alt = { gross: 15 }; },
  ]) {
    const c = springCase();
    unsafe(c);
    assert.deepEqual(previewCandidates(c.history, c.shows, springWeek, springNow), []);
  }
});

test('verified preview recovery stages only new rows without changing existing fields or history', () => {
  const { history, shows, parsedPage, match, row } = springCase();
  const before = structuredClone(history);
  const draft = stageLeadingPreviews(history, shows, springWeek, parsedPage, match, springNow);
  assert.deepEqual(draft, { new: toHistoryEntry(row) });
  assert.deepEqual(history, before);
  Object.assign(history.weeks[springWeek], draft);
  assert.deepEqual(previewCandidates(history, shows, '2026-03-29', springNow), ['new']);
  assert.throws(() => stageLeadingPreviews(history, shows, springWeek, parsedPage, match, springNow));
});

test('leading preview check refuses the entire week on a mismatch or uncertain identity', () => {
  for (const alter of [
    p => { p.schemaError = 'invalid'; },
    p => { p.weekEnding = '2026-03-29'; }, p => { p.weekTotalGross = null; },
    p => { p.weekTotalGross = 3241500; }, p => { p.rows.pop(); p.weekTotalGross = 2541403; },
    p => { p.rows.shift(); p.weekTotalGross = 700000; },
    p => { p.rows.push({ ...p.rows[1] }); p.weekTotalGross += 700000; },
    p => { p.rows[0].gross += 10; p.weekTotalGross += 10; },
    p => { p.rows[0].attendance -= 1; }, p => { p.rows[0].performances = 7; },
    p => { p.rows[1].theater = 'Broadway Theatre'; }, p => { p.rows[1].show = 'Other'; },
    p => { p.rows[1].perfs = 1; }, p => { p.rows[1].previews = 0; },
    p => { p.rows[1].previews = null; }, p => { p.rows[1].previews = 5; },
    p => { p.rows[1].attendance = null; }, p => { p.rows[1].atp = 10; },
    p => { p.rows[1].seatsOffered = 2000; }, p => { p.rows[1].capacityPct = 75; },
    p => { p.rows[1].seatsOffered = null; }, p => { p.rows[1].seatsInTheatre = 0; },
  ]) {
    const { history, shows, parsedPage, match } = springCase(), before = structuredClone(history);
    alter(parsedPage);
    assert.throws(() => stageLeadingPreviews(history, shows, springWeek, parsedPage, match, springNow));
    assert.deepEqual(history, before);
  }
});

test('leading checks match the retained union to the printed total even at rounding limits', () => {
  const c = springCase();
  // Source rows sum within $2. Retaining the old $1 difference would miss by $3.
  c.parsedPage.rows[0].gross -= 1;
  c.parsedPage.weekTotalGross = c.parsedPage.rows[0].gross + c.row.gross - 2;
  assert.equal(weekTotalMismatch(c.parsedPage), null);
  assert.throws(() => stageLeadingPreviews(c.history, c.shows, springWeek, c.parsedPage, c.match, springNow),
    /Proposed week/);
  const dup = springCase();
  assert.throws(() => stageLeadingPreviews(dup.history, dup.shows, springWeek, dup.parsedPage, () => 'prior', springNow),
    /Duplicate/);
  const wrong = springCase();
  wrong.row.show = 'Very Different Production';
  assert.throws(() => stageLeadingPreviews(wrong.history, wrong.shows, springWeek, wrong.parsedPage,
    title => title === 'Hamilton' ? 'prior' : 'new', springNow), /Unconfirmed/);
});

test('manual preview recovery requires one exact Sunday and optionally one digest', () => {
  const date = '--preview-week=' + springWeek, token = 'a'.repeat(64), flag = '--preview-digest=' + token;
  for (const args of [[], ['--dry-run'], ['--refill-preview-perfs'], ['--weeks', '5']]) {
    assert.equal(parsePreviewRequest(args), null);
  }
  assert.deepEqual(parsePreviewRequest([date]), { week: springWeek, digest: null });
  assert.deepEqual(parsePreviewRequest([date, flag]), { week: springWeek, digest: token });
  for (const args of [[date, date], [date, '--dry-run'], [flag, date], [flag], [date, flag, flag],
    [date, flag.slice(0, -1)], [date, flag + '\n'], ['--preview-week', springWeek], [date + ' '],
    ['--preview-week=2026-04-07'], ['--preview-week=2026-02-29'], ['--weeks', '1', date],
    [date, '--refill-gaps'], ['--preview-typo']]) {
    assert.throws(() => parsePreviewRequest(args), /preview-week/);
  }
});

test('a review pins untouched input bytes as well as the exact additions in a stable order', () => {
  const { row } = springCase(), entry = toHistoryEntry(row);
  const before = Buffer.from('{}');
  const digest = previewDigest(before, springWeek, { z: entry, a: entry });
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(previewDigest(before, springWeek, { a: entry, z: entry }), digest);
  assert.notEqual(previewDigest(Buffer.from('{}\n'), springWeek, { a: entry, z: entry }), digest);
  assert.notEqual(previewDigest(before, '2026-03-29', { a: entry, z: entry }), digest);
  assert.notEqual(previewDigest(before, springWeek, { a: entry, b: entry }), digest);
  for (const k of Object.keys(entry)) {
    assert.notEqual(previewDigest(before, springWeek, { a: entry, z: { ...entry, [k]: entry[k] + 1 } }), digest);
  }
});

test('applying a reviewed week cannot replace rows, reuse stale bytes, or leave a partial file', t => {
  const { tmpdir } = require('node:os');
  const { history, row } = springCase(), additions = { new: toHistoryEntry(row) };
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'preview-starts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'history.json');
  const before = Buffer.from(JSON.stringify(history, null, 2) + '\n');
  const request = { week: springWeek, digest: previewDigest(before, springWeek, additions) };
  for (const target of [{}, [], null]) {
    const input = Buffer.from(JSON.stringify({ ...history, weeks: { [springWeek]: target } }));
    const digest = previewDigest(input, springWeek, additions);
    fs.writeFileSync(file, input, { mode: 0o600 });
    assert.throws(() => savePreviews(file, input, additions, { ...request, digest }), /nonempty/i);
    assert.deepEqual(fs.readFileSync(file), input);
  }
  fs.writeFileSync(file, before, { mode: 0o600 });
  for (const digest of [null, '0'.repeat(64)]) {
    assert.throws(() => savePreviews(file, before, additions, { ...request, digest }), /digest/i);
    assert.deepEqual(fs.readFileSync(file), before);
  }
  fs.appendFileSync(file, '\n');
  assert.throws(() => savePreviews(file, before, additions, request), /changed/i);
  assert.equal(fs.readFileSync(file, 'utf8'), before + '\n');
  fs.writeFileSync(file, before);
  savePreviews(file, before, additions, request);
  const after = fs.readFileSync(file);
  Object.assign(history.weeks[springWeek], additions);
  assert.deepEqual(JSON.parse(after), history);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.throws(() => savePreviews(file, before, additions, request));
  const next = previewDigest(after, springWeek, additions);
  assert.throws(() => savePreviews(file, after, additions, { ...request, digest: next }), /existing/i);
  assert.deepEqual(fs.readFileSync(file), after);
  assert.deepEqual(fs.readdirSync(dir), ['history.json']);
});

test('manual reports and unsuccessful attempts cannot publish a private history change', () => {
  const file = new URL('../../.github/workflows/backfill-grosses.yml', import.meta.url);
  const workflow = require('js-yaml').load(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.equal(workflow.concurrency.group, 'data-grosses-writers');
  const steps = workflow.jobs.backfill.steps;
  const run = steps.find(s => s.id === 'backfill');
  for (const step of steps.filter(s => s.run)) {
    assert.doesNotMatch(step.run, /\$\{\{[^}]*inputs\.preview_(?:week|digest)\b/, step.name);
  }
  const summary = steps.find(s => s.name === 'Summary');
  assert.equal(summary.env.PREVIEW_MODE, "${{ inputs.preview_week != '' || inputs.preview_digest != '' }}");
  assert.match(summary.run, /if \[ "\$PREVIEW_MODE" = "true" \]/);
  const pushes = steps.filter(s => s.uses?.endsWith('/push-core-data'));
  assert.equal(pushes.length, 1);
  assert.ok(steps.indexOf(run) < steps.indexOf(pushes[0]));
  assert.doesNotMatch(run.run, /\$\{\{\s*(?:github\.event\.)?inputs\./);
  assert.match(run.run, /npx tsx scripts\/backfill-grosses-history\.ts "\$\{args\[@\]\}"/);
  assert.ok(run.run.indexOf('preview_applied=true') > run.run.indexOf('npx tsx'));
  assert.equal(pushes[0].if.trim().replace(/\s+/g, ' '),
    "always() && ((inputs.preview_week == '' && inputs.preview_digest == '') || " +
    "(success() && !cancelled() && inputs.preview_week != '' && inputs.preview_digest != '' && " +
    "steps.backfill.outputs.preview_applied == 'true' && steps.changes.outputs.has_changes == 'true'))");
});
