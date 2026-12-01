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
