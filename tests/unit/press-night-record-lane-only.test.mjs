// BRO-8905: a lane-only night (no shadow run) must be graded from the real drop, never from a guessed embargo, and never
// let the lane move its own start line. Real functions only (CLAUDE.md rule 15); no review text in fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lib = require('../../scripts/lib/press-night-record.js');
const ledger = require('../../scripts/lib/opening-night-lane/ledger.js');

const EMB = '2026-12-07T03:00:00.000Z'; // assumed (market default); the real drop is 04:28Z
const t = (hhmm, day = '2026-12-07') => `${day}T${hhmm}:00.000Z`;
const rv = (outlet, critic, extra = {}) => ({ outlet, critic, tier: 1, date: '2026-12-06', ...extra });

function night({ ledgerRows = null, liveAt = '04:45' } = {}) {
  const rec = lib.emptyRecord({ showId: 'galileo-2026', night: '2026-12-06', market: 'broadway', embargoAt: EMB, embargoSource: 'market-default' });
  lib.applySample(rec, { at: t('02:55'), reviews: [] });
  lib.applySample(rec, { at: t(liveAt), reviews: [rv('Variety', 'A'), rv('Chicago Tribune', 'B')] });
  rec.publishedBy = { path: 'lane', method: 'lane-only-decision', checks: [] };
  if (ledgerRows) {
    rec.laneShadow = lib.laneShadowFrom({ ledgerRows });
    lib.stampLanePublishInstants(rec);
  }
  return rec;
}
const disc = (at, url, extra = {}) => ({ stage: 'discovered', at, reviewKey: url, meta: { url, ...extra } });

test('ledger instants make the outlet publish exact and start the clock at the real drop', () => {
  const rec = night({ ledgerRows: [
    disc(t('04:30'), 'https://variety.com/2026/legit/reviews/galileo', { outletId: 'variety', publishedAt: t('04:28') }),
    disc(t('04:32'), 'https://chicagotribune.com/2026/12/06/galileo', { outletId: 'chicago-tribune', publishedAt: t('04:29') }),
  ] });
  assert.equal(rec.firstOutletPublishAt.precision, 'exact');
  assert.equal(rec.firstOutletPublishAt.at, t('04:28'));
  const rel = lib.observedRelease(rec);
  assert.equal(rel.observedFrom, 'outlet-publish');
  assert.equal(rel.observedAt, t('04:28'));
  const res = lib.evaluateCheck(rec);
  assert.equal(res.release.verdictUses, 'observed');
});

test('missing snapshots stay UNKNOWN: no discovery, no exact time, the assumed clock is kept and never PASSes', () => {
  const rec = night();
  assert.equal(lib.observedRelease(rec), null);
  const res = lib.evaluateCheck(rec);
  assert.notEqual(res.verdict, 'PASS');
  const fl = res.gates.find((g) => g.name === 'first-live');
  assert.equal(fl.status, 'unknown');
});

test('lane discovery alone only bounds first-live; it cannot move the start line', () => {
  const rec = night({ ledgerRows: [disc(t('04:30'), 'https://variety.com/2026/legit/reviews/galileo', { outletId: 'variety' })] });
  assert.equal(rec.firstOutletPublishAt.precision, 'approx');
  assert.equal(lib.observedRelease(rec), null, 'the graded lane must not set its own release');
  const res = lib.evaluateCheck(rec);
  assert.equal(res.release, undefined);
  assert.notEqual(res.verdict, 'PASS');
});

test('a discovery earlier than the outlet instant, without an instant of its own, leaves the assumed clock in force', () => {
  const rec = night({ ledgerRows: [
    disc(t('04:31'), 'https://variety.com/2026/legit/reviews/galileo', { outletId: 'variety', publishedAt: t('04:28') }),
    disc(t('03:40'), 'https://nytimes.com/2026/12/06/theater/galileo.html', { outletId: 'nytimes' }), // no instant: may have dropped at 03:10
  ] });
  const res = lib.evaluateCheck(rec);
  assert.ok(res.release, 'the outlet instant still reports an observed release');
  assert.equal(res.release.verdictUses, 'assumed');
  assert.notEqual(res.verdict, 'PASS');
});

test('a late discovery cannot turn a real miss into PASS', () => {
  // Published 04:28, site live only at 07:30: three hours slow however the lane's discovery times look.
  const rec = night({ liveAt: '07:30', ledgerRows: [
    disc(t('07:29'), 'https://variety.com/2026/legit/reviews/galileo', { outletId: 'variety', publishedAt: t('04:28') }),
  ] });
  const fl = lib.evaluateCheck(rec).gates.find((g) => g.name === 'first-live');
  assert.notEqual(fl.status, 'pass');
});

test('an outlet instant far from the date the site shows is ignored (a bad parse cannot invent a start)', () => {
  const rec = night({ ledgerRows: [
    disc(t('04:30'), 'https://variety.com/2026/legit/reviews/galileo', { outletId: 'variety', publishedAt: '2026-11-01T10:00:00.000Z' }),
  ] });
  assert.equal(rec.firstOutletPublishAt.precision, 'approx');
});

test('an instant after the lane found the page is dropped as impossible', () => {
  const ls = lib.laneShadowFrom({ ledgerRows: [disc(t('04:30'), 'https://variety.com/x', { outletId: 'variety', publishedAt: t('05:00') })] });
  assert.deepEqual(ls.publishedByOutlet, {});
});

test('ledger: discovered line carries the instant through the job log and parses back', () => {
  const ev = ledger.buildEvent({ show: 'galileo-2026', night: '2026-12-06', reviewKey: 'https://variety.com/x', stage: 'discovered', at: t('04:30'), meta: { outletId: 'variety', publishedAt: t('04:28') } });
  const line = `2026-12-07T04:30:06.1Z [lane-ledger] ${ev.at} ${ev.stage} ${ev.reviewKey}${ledger.echoSuffix(ev)}`;
  const [back] = ledger.parseLedgerLog(line, { show: 'galileo-2026', night: '2026-12-06' });
  assert.equal(back.meta.publishedAt, t('04:28'));
  assert.equal(back.meta.outletId, 'variety');
  assert.equal(ledger.parseLedgerLog('[lane-ledger] 2026-12-07T04:30:06.148Z discovered https://a.b/c', {}).length, 1, 'old lines without a suffix still parse');
});
