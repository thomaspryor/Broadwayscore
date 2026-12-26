// BRO-8630: washpost / newyorker find the right link (URL_FIND) before the logged-in browser reads a stale stored url.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const LUF = require('./gap-login-url-first.js');
const { selectStrategy } = require('./gap-strategy-table.js');

const base = { hasUrl: true, browserPlanned: true, urlFindTried: false, env: {} };

test('washpost and newyorker: URL_FIND moves directly before BROWSER_SESSION', () => {
  for (const outletId of ['washpost', 'newyorker']) {
    const r = LUF.loginUrlFirstOrder({ ...base, outletId, order: ['BROWSER_SESSION', 'ARCHIVE', 'REFETCH_FREE', 'URL_FIND', 'PAID_FETCH'] });
    assert.equal(r.applied, true);
    assert.deepEqual(r.order, ['URL_FIND', 'BROWSER_SESSION', 'ARCHIVE', 'REFETCH_FREE', 'PAID_FETCH']);
  }
  // added when the class order lacks it, never duplicated
  const r = LUF.loginUrlFirstOrder({ ...base, outletId: 'washpost', order: ['REFETCH_FREE', 'BROWSER_SESSION', 'ARCHIVE'] });
  assert.deepEqual(r.order, ['REFETCH_FREE', 'URL_FIND', 'BROWSER_SESSION', 'ARCHIVE']);
});

test('order unchanged: other outlet, no url, browser not planned, URL_FIND already tried, no browser in order, switch off', () => {
  const order = ['BROWSER_SESSION', 'ARCHIVE', 'URL_FIND'];
  for (const a of [
    { outletId: 'nytimes' }, { outletId: 'wsj' },
    { outletId: 'washpost', hasUrl: false },
    { outletId: 'washpost', browserPlanned: false },
    { outletId: 'newyorker', urlFindTried: true },
    { outletId: 'washpost', env: { GAP_LOGIN_URL_FIRST_DISABLED: '1' } },
  ]) {
    const r = LUF.loginUrlFirstOrder({ ...base, order, ...a });
    assert.equal(r.applied, false, JSON.stringify(a));
    assert.deepEqual(r.order, order);
  }
  assert.equal(LUF.loginUrlFirstOrder({ ...base, outletId: 'washpost', order: ['ARCHIVE', 'URL_FIND'] }).applied, false);
});

test('urlFindTried: only an evidence outcome uses up the one shot', () => {
  assert.equal(LUF.urlFindTried([]), false);
  assert.equal(LUF.urlFindTried([{ strategy: 'URL_FIND', outcome: 'non_evidence' }]), false); // index outage
  assert.equal(LUF.urlFindTried([{ strategy: 'BROWSER_SESSION', outcome: 'no_evidence' }]), false);
  for (const outcome of ['no_evidence', 'rejected', 'recovered', 'pending_push']) assert.equal(LUF.urlFindTried([{ strategy: 'URL_FIND', outcome }]), true);
  // BRO-8645: no_evidence while Wayback/Common Crawl errored is an index outage, not a shot
  for (const m of [{ WAYBACK_CDX: 'error', COMMON_CRAWL: 'ok' }, { WAYBACK_CDX: 'ok', COMMON_CRAWL: 'error' }, { WAYBACK_CDX: 'error', COMMON_CRAWL: 'error' }])
    assert.equal(LUF.urlFindTried([{ strategy: 'URL_FIND', outcome: 'no_evidence', detail: { methods: m } }]), false);
  assert.equal(LUF.urlFindTried([{ strategy: 'URL_FIND', outcome: 'no_evidence', detail: { methods: { WAYBACK_CDX: 'ok', COMMON_CRAWL: 'ok' } } }]), true);
});

// The driver plan itself (gap-strategy-table.selectStrategy), as the driver calls it.
const sel = (o) => selectStrategy({ hasUrl: true, hasAdapter: true, runGates: {}, ...o });

test('driver plan: an explicit washpost/newyorker run picks URL_FIND before the browser', () => {
  assert.equal(sel({ gapClass: 'PAYWALL_PAGE', outletId: 'newyorker' }).strategy, 'URL_FIND');
  assert.equal(sel({ gapClass: 'SHORT_UNVERIFIED', outletId: 'newyorker' }).strategy, 'URL_FIND');
  assert.equal(sel({ gapClass: 'GARBAGE_PAGE', outletId: 'washpost' }).strategy, 'URL_FIND');
  // refetch not spent (collector cooldown) no longer hides URL_FIND for these outlets
  const r = sel({ gapClass: 'TRUNCATED_OTHER', outletId: 'washpost', eligible: (s) => (s === 'REFETCH_FREE' ? { ok: false, reason: 'collector_cooldown' } : { ok: true, reason: 'x' }) });
  assert.equal(r.strategy, 'URL_FIND');
});

test('driver plan: fallbacks keep the browser reachable', () => {
  // URL_FIND already had its shot -> the browser reads the stored url
  assert.equal(sel({ gapClass: 'PAYWALL_PAGE', outletId: 'newyorker', urlFindTried: true }).strategy, 'BROWSER_SESSION');
  // URL_FIND in cooldown / exhausted -> the browser
  assert.equal(sel({ gapClass: 'PAYWALL_PAGE', outletId: 'washpost', eligible: (s) => (s === 'URL_FIND' ? { ok: false, reason: 'url_find_exhausted' } : { ok: true, reason: 'x' }) }).strategy, 'BROWSER_SESSION');
  // other subscriber outlets keep browser-first
  assert.equal(sel({ gapClass: 'PAYWALL_PAGE', outletId: 'nytimes' }).strategy, 'BROWSER_SESSION');
  // no login tonight (nightly: adapter off, or run gate closed) -> unchanged order
  assert.equal(sel({ gapClass: 'PAYWALL_PAGE', outletId: 'newyorker', hasAdapter: false, hasAnyAdapter: true }).strategy, 'ARCHIVE');
  assert.equal(sel({ gapClass: 'PAYWALL_PAGE', outletId: 'newyorker', runGates: { BROWSER_SESSION: { ok: false, reason: 'auth_failed:x' } } }).strategy, 'ARCHIVE');
});

// Cousin (BRO-8630): a Wayback find stored "https://www.newyorker.com:80/..." (kinky-boots-2013), so the
// logged-in browser hit ERR_SSL_PROTOCOL_ERROR on the very link URL_FIND had found.
test('URL_FIND index candidates never keep a default port through the https upgrade', () => {
  const UF = require('./gap-url-find.js');
  const txt = [
    'http://www.newyorker.com:80/goings-on-about-town/theatre/kinky-boots-2 20130501000000 200',
    'http://www.newyorker.com/goings-on-about-town/theatre/kinky-boots-2 20130601000000 200',
    'https://www.newyorker.com:443/magazine/2013/04/15/kinky-boots-review 20130415000000 200',
  ].join('\n');
  const urls = UF.parseCdxCandidates(txt, 'Kinky Boots').map((c) => c.url);
  assert.deepEqual(urls, ['https://www.newyorker.com/goings-on-about-town/theatre/kinky-boots-2', 'https://www.newyorker.com/magazine/2013/04/15/kinky-boots-review']);
  assert.equal(UF.stripDefaultPort('http://example.com:8080/a'), 'http://example.com:8080/a');
});

// Ship-check P1 (Claude + Codex): a login-url-first row that gets no URL_FIND slot must keep its browser read.
test('no URL_FIND slot: the row falls back to its browser read, other URL_FIND rows still wait', () => {
  const UF = require('./gap-url-find.js');
  const mk = (key, outletId) => {
    const o = { reviewKey: key, outletId, gapClass: 'PAYWALL_PAGE', hasUrl: true };
    const s = sel({ gapClass: 'PAYWALL_PAGE', outletId });
    return { ...o, strategy: s.strategy, loginUrlFirst: !!s.loginUrlFirst, recency: 'historic', attempts: 1,
      reselect: (g) => sel({ gapClass: 'PAYWALL_PAGE', outletId, runGates: g }) };
  };
  const wp = mk('a/washpost--x.json', 'washpost');
  assert.equal(wp.strategy, 'URL_FIND');
  assert.equal(wp.loginUrlFirst, true);
  const plain = { reviewKey: 'b/nytimes--y.json', outletId: 'nytimes', strategy: 'URL_FIND', recency: 'historic', attempts: 1 };
  const out = UF.planUrlFindWork([wp, plain], { paidSlots: 0, freeSlots: 0, freeInPlace: true, tierOf: () => 1, noSlot: LUF.noSlotFallback });
  assert.deepEqual(out.map((c) => `${c.reviewKey}:${c.strategy}`), ['a/washpost--x.json:BROWSER_SESSION']);
  // with a slot it stays URL_FIND first
  const out2 = UF.planUrlFindWork([wp], { paidSlots: 1, freeSlots: 0, freeInPlace: true, tierOf: () => 1, noSlot: LUF.noSlotFallback });
  assert.equal(out2[0].strategy, 'URL_FIND');
  // not a login-url-first row -> no fallback
  assert.equal(LUF.noSlotFallback(plain), null);
});

// Codex P1: the right link found but only its teaser read free -> the login reads that link.
test('teaser of a found link is handed to the login on washpost/newyorker only; a real wall goes first', () => {
  const UF = require('./gap-url-find.js');
  const open = { browserGateOpen: true, browserEnabled: true, hasAdapter: true };
  const got = { ok: false, foundUnreadable: [{ url: 'https://www.washingtonpost.com/a', code: 'too_short', method: 'WAYBACK_CDX' }] };
  assert.equal(UF.walledHandoffLink(got, { ...open, outletId: 'washpost' }).url, 'https://www.washingtonpost.com/a');
  assert.equal(UF.walledHandoffLink(got, { ...open, outletId: 'nytimes' }), null);
  assert.equal(UF.walledHandoffLink(got, { ...open, outletId: 'washpost', hasAdapter: false }), null);
  const both = { ok: false, foundUnreadable: [got.foundUnreadable[0], { url: 'https://www.washingtonpost.com/b', code: 'paywalled', method: 'SERP' }] };
  assert.equal(UF.walledHandoffLink(both, { ...open, outletId: 'washpost' }).url, 'https://www.washingtonpost.com/b');
});
