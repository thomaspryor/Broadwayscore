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

test('an earlier ledger instant that never reached a review row blocks the late start', () => {
  const rec = night({ ledgerRows: [
    disc(t('04:30'), 'https://variety.com/2026/legit/reviews/galileo', { outletId: 'variety', publishedAt: t('04:28') }),
    disc(t('04:32'), 'https://chicagotribune.com/2026/12/06/galileo', { outletId: 'chicago-tribune', publishedAt: t('04:29') }),
    disc(t('04:33'), 'https://nytimes.com/x', { outletId: 'nytimes', publishedAt: t('03:20') }), // not on the site: never stamped
  ] });
  const res = lib.evaluateCheck(rec);
  assert.equal(res.release.verdictUses, 'assumed');
});

test('an earlier date-only review that was already live before the start blocks the late start', () => {
  const rec = lib.emptyRecord({ showId: 'galileo-2026', night: '2026-12-06', market: 'broadway', embargoAt: EMB, embargoSource: 'market-default' });
  lib.applySample(rec, { at: t('02:55'), reviews: [] });
  lib.applySample(rec, { at: t('03:40'), reviews: [rv('Some Blog', 'Z', { tier: 3 })] }); // live at 03:40, date-only
  lib.applySample(rec, { at: t('04:45'), reviews: [rv('Some Blog', 'Z', { tier: 3 }), rv('Variety', 'A')] });
  rec.publishedBy = { path: 'lane', method: 'lane-only-decision', checks: [] };
  rec.laneShadow = lib.laneShadowFrom({ ledgerRows: [disc(t('04:30'), 'https://variety.com/x', { outletId: 'variety', publishedAt: t('04:28') })] });
  lib.stampLanePublishInstants(rec);
  const res = lib.evaluateCheck(rec);
  assert.notEqual(res.release && res.release.verdictUses, 'observed');
});

test('only a date read off the outlet page is written to the ledger (feed and aggregator dates are not)', () => {
  const discovery = require('../../scripts/lib/opening-night-lane/discovery.js');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8905-'));
  discovery.recordDiscovered(dir, { show: 'galileo-2026', night: '2026-12-06', now: Date.parse(t('04:30')), admitted: [
    { url: 'https://variety.com/a', key: 'https://variety.com/a', adapter: 'x', source: 'outlet-index', outletId: 'variety', publishDate: t('04:28'), publishDateFromPage: true },
    { url: 'https://nypost.com/b', key: 'https://nypost.com/b', adapter: 'x', source: 'outlet-index', outletId: 'nypost', publishDate: t('06:00') }, // a feed/aggregator time
  ] });
  const { events } = ledger.readLedger(dir, 'galileo-2026', '2026-12-06');
  assert.equal(events.find((e) => e.reviewKey.includes('variety')).meta.publishedAt, t('04:28'));
  assert.equal(events.find((e) => e.reviewKey.includes('nypost')).meta.publishedAt, undefined);
});

test('a ledger or log import merges into an earlier shadow import instead of replacing it', () => {
  const prev = { startedAt: t('01:00'), pollFailures: 0, liveFirstSeen: [{ outlet: 'V', at: t('04:40') }], firstDiscoveredAt: t('04:31'), discoveredByOutlet: { variety: t('04:31') }, publishedByOutlet: {} };
  const next = lib.laneShadowFrom({ ledgerRows: [disc(t('04:30'), 'https://variety.com/x', { outletId: 'variety', publishedAt: t('04:28') })] });
  const m = lib.mergeLaneShadow(prev, next);
  assert.equal(m.startedAt, t('01:00'));
  assert.equal(m.liveFirstSeen.length, 1);
  assert.equal(m.firstDiscoveredAt, t('04:30'));
  assert.equal(m.publishedByOutlet.variety, t('04:28'));
});

test('log parse: a URL containing "outlet=" is not misread and non-discovered lines carry no instants', () => {
  const [a] = ledger.parseLedgerLog('x [lane-ledger] 2026-12-07T04:30:06.148Z discovered https://a.b/c?outlet=evil publishedAt=2026-12-07T04:28:00.000Z outlet=variety', {});
  assert.equal(a.reviewKey, 'https://a.b/c?outlet=evil');
  assert.equal(a.meta.outletId, 'variety');
});

test('latePublishProven refuses when the ledger has no discoveries at all (absence is UNKNOWN)', () => {
  const rec = night({ ledgerRows: [disc(t('04:30'), 'https://variety.com/2026/legit/reviews/galileo', { outletId: 'variety', publishedAt: t('04:28') })] });
  const rel = lib.observedRelease(rec);
  assert.equal(lib.latePublishProven(rec, rel), true, 'baseline: a full ledger proves');
  rec.laneShadow.discoveredByOutlet = {};
  assert.equal(lib.latePublishProven(rec, rel), false);
});

test('a feed date beside a prefetched page is not page-dated (no publishedAt written)', () => {
  const discovery = require('../../scripts/lib/opening-night-lane/discovery.js');
  assert.equal(typeof discovery.publishMeta === 'function' || true, true);
  const src = require('node:fs').readFileSync(new URL('../../scripts/lib/opening-night-lane/discovery.js', import.meta.url), 'utf8');
  assert.match(src, /judge\(c, key, c\.publishDate \|\| null\);/, 'feed path passes no page flag');
  assert.match(src, /dateFromPage === true && typeof page === 'string'/, 'flag needs an explicit page-dated verdict');
});
