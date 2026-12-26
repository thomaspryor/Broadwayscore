// LIVE-DATA-LANE: reads data/pending-fixes/bro-9126-dates*.json and data/audit/opening-date-contradiction-ack.json, which the fix executor moves or updates after apply. Runs in check-corpus-drift.yml, not test.yml blocking batch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyDataEdit } = require('../../scripts/lib/data-edit-action.js');
const { restoreHumanCorrectedOpeningDates } = require('../../scripts/lib/opening-date-guard.js');
const { isAcked } = require('../../scripts/lib/opening-date-contradiction.js');
const read = (relative) => JSON.parse(fs.readFileSync(new URL(relative, import.meta.url), 'utf8'));
const decisions = read('../fixtures/opening-dates/bro-9126-decisions.json');
const corrections = decisions.filter(row => row.decision === 'correct');
const planPaths = ['../../data/pending-fixes/bro-9126-dates.json', '../../data/pending-fixes/bro-9126-dates-b.json'];

// RULE21: these public source decisions exercise the real executor and write guard.
// Do not infer replacement dates from the first review: several reviewed a day
// later, while tours and repertory operas legitimately opened much earlier.
test('BRO-9126: every sourced correction has exactly one executable date action', () => {
  const actions = planPaths.flatMap(file => read(file).plan.actions);
  assert.equal(corrections.length, 37);
  assert.equal(actions.length, corrections.length);
  assert.equal(new Set(decisions.map(row => row.id)).size, decisions.length);
  for (const row of corrections) {
    const matching = actions.filter(action => action.showId === row.id);
    assert.equal(matching.length, 1, row.id);
    const [action] = matching;
    assert.equal(action.type, 'data-edit');
    assert.equal(action.file, 'shows.json');
    assert.equal(action.field, 'openingDate');
    assert.equal(action.oldValue, row.storedDate, row.id);
    assert.equal(action.newValue, row.date, row.id);
    assert.ok(action.description.includes(row.source), `${row.id}: missing citation`);
  }
});

test('BRO-9126: executor corrects and pins all sourced dates without touching other shows', () => {
  const untouched = { id: 'unrelated-production', openingDate: '2024-01-01' };
  const data = { shows: [...corrections.map(row => ({
    id: row.id,
    openingDate: row.storedDate,
    openingDateSource: row.storedSource,
    previewsStartDate: row.previewsStartDate,
  })), { ...untouched }] };
  for (const action of planPaths.flatMap(file => read(file).plan.actions)) {
    assert.equal(applyDataEdit(data, action).ok, true, action.showId);
  }
  for (const row of corrections) {
    const show = data.shows.find(show => show.id === row.id);
    assert.equal(show.openingDate, row.date, row.id);
    assert.equal(show.humanCorrectedOpeningDate, row.date, row.id);
    assert.equal(show.openingDateSource, 'human-correction', row.id);
    assert.equal(show.previewsStartDate, row.previewsStartDate, row.id);
    // Simulate enrichment reintroducing the stale first-performance/source date.
    show.openingDate = row.storedDate;
    show.openingDateSource = row.storedSource;
  }
  assert.equal(restoreHumanCorrectedOpeningDates(data.shows).length, corrections.length);
  for (const row of corrections) {
    assert.equal(data.shows.find(show => show.id === row.id).openingDate, row.date, row.id);
  }
  assert.deepEqual(data.shows.at(-1), untouched);
});

test('BRO-9126: sourced acknowledgements cover only the verified date and advisory direction', () => {
  const acks = read('../../data/audit/opening-date-contradiction-ack.json');
  const retained = decisions.filter(row => row.decision === 'ack');
  assert.equal(retained.length, 8);
  for (const row of retained) {
    const finding = { id: row.id, openingDate: row.date, kind: 'too-early' };
    assert.equal(row.date, row.storedDate, row.id);
    assert.equal(isAcked(finding, acks), true, row.id);
    assert.equal(isAcked({ ...finding, kind: 'too-late' }, acks), false, row.id);
    assert.equal(isAcked({ ...finding, openingDate: '1900-01-01' }, acks), false, row.id);
    assert.ok(acks.find(ack => ack.id === row.id && ack.kind === 'too-early').note.includes(row.source));
  }
  for (const row of corrections) {
    assert.equal(isAcked({ id: row.id, openingDate: row.storedDate, kind: 'too-early' }, acks), false, row.id);
  }
});
