import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ref = require('../../scripts/lib/we-season-reference');
const { parseShortDate } = require('../../scripts/lib/show-score-status');
const { historicalDateProvenance } = require('../../scripts/lib/we-historical-dates');
// Frozen fixtures, never the live data/audit files: bots rewrite those, and a
// test that reads them can turn main red on a data commit (live-data-lane lint).
const FIXTURE_ROOT = new URL('../fixtures/we-historical-sourced-dates/', import.meta.url).pathname;
const reference = require('../fixtures/we-historical-sourced-dates/reference-2015-2016.json').reference;
const EVIDENCE = require('../fixtures/we-historical-sourced-dates/data/audit/we-season-reference/run-date-evidence.json').seasons;
const dateEvidence = EVIDENCE['2015-2016'];
const candidatesFor = (season, rows) => ref.referenceCandidates({ season, reference: rows, shows: [], dateEvidence: EVIDENCE[season] || [] });

test('RULE21: incomplete closing dates stay unknown in both source parsers', () => {
  assert.equal(ref.parseTheatricaliaDates('23rd April – July 2013').end, null);
  assert.equal(ref.parseTheatricaliaDates('1st January – February 2016').end, null);
  assert.equal(parseShortDate('May 2026'), null);
  assert.equal(parseShortDate('February 2028'), null);
  assert.equal(ref.parseTheatricaliaDates('23rd April – 27th July 2013').end, '2013-07-27');
  assert.match(parseShortDate('Mar 08'), /^\d{4}-03-08$/);
});

test('RULE21: real reference candidates receive archived run dates, not guessed press nights', () => {
  const candidates = candidatesFor('2015-2016', reference);
  const here = candidates.find(c => c.title === 'Here We Go');
  assert.equal(here.previewsStartDate, '2015-11-25');
  assert.equal(here.openingDate, '2015-11-27');
  assert.equal(here.closingDate, '2015-12-19');
  assert.equal(here.openingDateSource, 'national-theatre-archive');
  assert.equal(here.closingDateSource, 'national-theatre-archive');
  assert.ok(here.dateEvidenceUrls.includes('https://catalogue.nationaltheatre.org.uk/CalmView/Record.aspx?id=PERF10038&src=CalmView.Performance'));
  const people = candidates.find(c => c.title === 'People, Places and Things');
  assert.equal(people.previewsStartDate, '2015-08-25');
  assert.equal(people.openingDate, '2015-09-01');
  assert.equal(people.closingDate, '2015-11-04');
  const unknown = candidatesFor('2015-2016', [{ ...reference.find(r => r.title === 'Here We Go'), venue: 'Dorfman Theatre' }])[0];
  assert.equal(unknown.closingDate, null, 'evidence must match the exact production and venue');
});

test('archived dates retain their provenance in the existing promotion writer', () => {
  const here = candidatesFor('2015-2016', reference).find(c => c.title === 'Here We Go');
  const provenance = historicalDateProvenance(here);
  assert.equal(provenance.openingDateSource, 'national-theatre-archive');
  assert.equal(provenance.closingDateSource, 'national-theatre-archive');
  assert.deepEqual(provenance.evidenceUrls, [here.sourceUrls.theatricalia, ...here.dateEvidenceUrls]);
  for (const [origin, source] of [['review-led', 'theatre-record'], ['olt', 'official-london-theatre'], ['reference', 'theatricalia'], ['listing', 'whatsonstage']]) {
    assert.deepEqual(historicalDateProvenance({ origin, openingDate: '2015-11-27' }), {
      openingDateSource: source, closingDateSource: source,
    });
  }
  assert.deepEqual(historicalDateProvenance({ origin: 'review-led' }), { closingDateSource: 'theatre-record' });
});

test('date evidence cannot cross a season, reference run, venue or source URL', () => {
  const here = reference.find(r => r.title === 'Here We Go');
  for (const changed of [{ start: '2016-12-01' }, { url: 'https://example.com/different-production' }, { venue: 'Dorfman Theatre' }, { title: 'Here We Go Again' }]) {
    const candidate = candidatesFor('2015-2016', [{ ...here, ...changed }])[0];
    assert.equal(candidate.closingDate, null);
    assert.equal(candidate.dateEvidenceUrls, undefined);
  }
  const otherSeason = candidatesFor('2014-2015', [here])[0];
  assert.equal(otherSeason.closingDate, null);
});

test('ambiguous, partial, unsourced and impossible date evidence fails closed', () => {
  const here = reference.find(r => r.title === 'Here We Go');
  const evidence = dateEvidence.find(r => r.title === here.title);
  const build = dateEvidence => ref.referenceCandidates({ season: '2015-2016', reference: [here], shows: [], dateEvidence });
  assert.throws(() => build([evidence, evidence]), /Ambiguous run-date evidence/);
  for (const changed of [
    { closingDate: '2015-12' }, { closingDate: '2015-11-31' }, { closingDate: '2015-11-01' },
    { previewsStartDate: '2015-11-28' }, { source: '' }, { evidenceUrls: [] }, { evidenceUrls: ['http://example.com'] },
  ]) assert.throws(() => build([{ ...evidence, ...changed }]), /Invalid run-date evidence/);
  const withoutEvidence = build([])[0];
  assert.equal(withoutEvidence.closingDate, null);
  assert.equal(withoutEvidence.openingDateSource, 'theatricalia-first-performance');
});

test('RULE21: All On Her Own belongs to the existing Harlequinade double bill', () => {
  const justifications = ref.loadGapJustifications(FIXTURE_ROOT, '2015-2016');
  assert.deepEqual(ref.validateGapJustifications(justifications, reference), []);
  const result = ref.referenceCoverage({ reference, justifications, shows: [{
    id: 'harlequinade-west-end-2015', title: 'Harlequinade', category: 'west-end',
    previewsStartDate: '2015-10-24', openingDate: '2015-11-07', closingDate: '2016-01-13',
  }] });
  assert.equal(result.present.find(r => r.title === 'All On Her Own')?.showId, 'harlequinade-west-end-2015');
});
