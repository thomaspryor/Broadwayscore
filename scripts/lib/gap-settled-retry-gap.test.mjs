// BRO-9487: short fixed retry gaps for closure-eligible (older closed) shows.
// Requires the real helpers (CLAUDE.md §15): gap-settled-retry-gap, gap-plan-order.backoffGate,
// gap-url-find.urlFindEligibility.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SR = require('./gap-settled-retry-gap.js');
const PO = require('./gap-plan-order.js');
const UF = require('./gap-url-find.js');

const H = 3600e3;
const NOW = Date.parse('2026-12-17T12:00:00Z');
const at = (hoursAgo) => new Date(NOW - hoursAgo * H).toISOString();
// n consecutive no-gain tries of `strategy`, the last one `lastH` hours ago.
const streak = (strategy, n, lastH) => Array.from({ length: n }, (_, i) => ({
  strategy, outcome: 'no_evidence', ts: at(lastH + (n - 1 - i) * 600),
}));
const ENV = {};
const gate = (strategy, n, lastH, closureEligible, env = ENV) => {
  const o = SR.retryGapOpts({ closureEligible, strategy, env });
  return PO.backoffGate(streak(strategy, n, lastH), strategy, { nowMs: NOW, fixedGapH: o.fixedGapH });
};

test('settledRetryGapH: owner table', () => {
  assert.equal(SR.settledRetryGapH('ARCHIVE'), 36);
  assert.equal(SR.settledRetryGapH('REFETCH_FREE'), 36);
  assert.equal(SR.settledRetryGapH('URL_FIND'), 120);
  assert.equal(SR.settledRetryGapH('PAID_FETCH'), 120);
  assert.equal(SR.settledRetryGapH('BROWSER_SESSION'), 120);
  assert.equal(SR.settledRetryGapH('URL_REDISCOVER'), null);
  assert.equal(SR.settledRetryGapH('toString'), null);
});

test('closure-eligible ARCHIVE: 4th no-gain try retried after 36h (was 288h)', () => {
  const ok = gate('ARCHIVE', 4, 37, true);
  assert.equal(ok.ok, true);
  assert.equal(ok.waitH, 36);
  const wait = gate('ARCHIVE', 4, 30, true);
  assert.equal(wait.ok, false);
  assert.equal(wait.reason, 'retry_backoff');
});

test('non-eligible ARCHIVE: still doubling, 21-day cap', () => {
  const r = gate('ARCHIVE', 4, 37, false);
  assert.equal(r.ok, false);
  assert.equal(r.waitH, 36 * 8);
  assert.equal(gate('ARCHIVE', 6, 37, false).waitH, 504);
  assert.equal(gate('ARCHIVE', 6, 505, false).ok, true);
  // unknown phase (undefined) behaves like today
  assert.equal(gate('ARCHIVE', 4, 37, undefined).waitH, 288);
});

test('closure-eligible URL_FIND / PAID_FETCH / BROWSER_SESSION: fixed 120h', () => {
  for (const s of ['URL_FIND', 'PAID_FETCH', 'BROWSER_SESSION']) {
    assert.equal(gate(s, 5, 119, true).ok, false, s);
    const r = gate(s, 5, 121, true);
    assert.equal(r.ok, true, s);
    assert.equal(r.waitH, 120, s);
    assert.equal(gate(s, 1, 100, true).waitH, 120, `${s} n=1 is fixed too`);
  }
  assert.equal(gate('REFETCH_FREE', 3, 37, true).ok, true);
});

test('no streak bound: a long streak on a settled show stays at the fixed gap', () => {
  assert.equal(SR.FIXED_GAP_MAX_STREAK, undefined);
  for (const n of [6, 7, 12]) {
    const r = gate('URL_FIND', n, 121, true);
    assert.equal(r.waitH, 120, `n=${n}`);
    assert.equal(r.ok, true, `n=${n}`);
  }
  // the same streak on a running show is at the 21-day cap
  assert.equal(gate('URL_FIND', 7, 121, false).waitH, 504);
});

test('explicit GAP_BACKOFF_BASE_H (sweep) keeps legacy doubling; 0/empty does not count', () => {
  for (const v of ['12', '0.01']) {
    const o = SR.retryGapOpts({ closureEligible: true, strategy: 'URL_FIND', env: { GAP_BACKOFF_BASE_H: v } });
    assert.equal(o.fixedGapH, null, v);
    assert.equal(o.reason, 'backoff_base_override');
  }
  for (const v of ['0', '', 'x']) {
    assert.equal(SR.retryGapOpts({ closureEligible: true, strategy: 'URL_FIND', env: { GAP_BACKOFF_BASE_H: v } }).fixedGapH, 120, `'${v}'`);
  }
  // the sweep's own env builder lands on the legacy path
  const W = require('./gap-url-find-sweep.js');
  const env = W.shardEnv({ slice: { serp: 10, bd: 10 }, parentPid: 1, budgetMin: 10, backoffBaseH: W.backoffBaseH(12), acceptMax: 5, n: 4, noWait: false });
  assert.equal(SR.retryGapOpts({ closureEligible: true, strategy: 'ARCHIVE', env }).fixedGapH, null);
});

test('kill switch', () => {
  const o = SR.retryGapOpts({ closureEligible: true, strategy: 'ARCHIVE', env: { GAP_SETTLED_FIXED_GAP_DISABLED: '1' } });
  assert.equal(o.fixedGapH, null);
  assert.equal(gate('ARCHIVE', 4, 37, true, { GAP_SETTLED_FIXED_GAP_DISABLED: '1' }).waitH, 288);
});

test('URL_FIND unreadable cooldown: 5 days for eligible, 7 days otherwise, 0 = no wait', () => {
  const tries = [{ strategy: 'URL_FIND', outcome: 'no_evidence', ts: at(121), detail: { foundUnreadable: [{ url: 'https://x.test/a', code: 'too_short' }], methods: {} } }];
  const elig = SR.retryGapOpts({ closureEligible: true, strategy: 'URL_FIND', env: ENV });
  assert.equal(elig.unreadableCooldownH, 120);
  assert.notEqual(UF.urlFindEligibility(tries, { nowMs: NOW, unreadableCooldownH: elig.unreadableCooldownH }).reason, 'url_find_unreadable_cooldown');
  assert.equal(UF.urlFindEligibility(tries, { nowMs: NOW }).reason, 'url_find_unreadable_cooldown');
  const recent = [{ ...tries[0], ts: at(100) }];
  assert.equal(UF.urlFindEligibility(recent, { nowMs: NOW, unreadableCooldownH: 120 }).reason, 'url_find_unreadable_cooldown');
  assert.notEqual(UF.urlFindEligibility(recent, { nowMs: NOW, cooldownH: 0, unreadableCooldownH: 120 }).reason, 'url_find_unreadable_cooldown');
  assert.equal(SR.retryGapOpts({ closureEligible: false, strategy: 'URL_FIND', env: ENV }).unreadableCooldownH, null);
});

test('driver wiring: both gates get the row\'s closureEligible (source pin)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'gap-recovery-driver.js'), 'utf8');
  assert.match(src, /urlFindEligibility\(live, \{ unreadableCooldownH: SRG\.retryGapOpts\(\{ closureEligible: row\.closureEligible, strategy \}\)\.unreadableCooldownH,/);
  assert.match(src, /const fenv = SRG\.fetchCooldownEnv\(\{ closureEligible: row\.closureEligible, strategy \}\);[^\n]*\n\s*const e = L\.strategyEligibility\([^\n]*env: fenv \}\);/);
  assert.match(src, /L\.fetchCooldownOverride\(show, fenv\)/);
  assert.match(src, /PO\.backoffGate\(live, strategy, \{[^}]*baseH: SRG\.backoffBaseOverride\(\), fixedGapH: SRG\.retryGapOpts\(\{ closureEligible: row\.closureEligible, strategy \}\)\.fixedGapH \}\)/);
});

test('fetch cooldown: a settled row with a fixed gap skips the 30-day retryAfter, caps still hold', () => {
  const L = require('./gap-recovery-ledger.js');
  const show = { id: 'x-2010', status: 'closed', openingDate: '2010-01-01', closingDate: '2010-06-01' };
  const review = { url: 'https://example.com/r' };
  const state = { evidenceAttempts: 1, lastPolicyReason: 'fetch_failed', retryAfter: new Date(Date.now() + 25 * 864e5).toISOString(), abandoned: false, supersededUrls: [], lostFreeUrls: [] };
  const run = (closureEligible) => L.strategyEligibility({ strategy: 'ARCHIVE', show, review, gapClass: 'TRUNCATED_OTHER', state, env: SR.fetchCooldownEnv({ closureEligible, strategy: 'ARCHIVE', env: {} }) });
  assert.equal(run(false).ok, false, 'running/unsettled: cooldown holds');
  assert.equal(run(false).reason, 'cooldown');
  assert.equal(run(true).ok, true, 'settled: fixed gap replaces it');
  const capped = L.strategyEligibility({ strategy: 'ARCHIVE', show, review, gapClass: 'TRUNCATED_OTHER', state: { ...state, abandoned: true }, env: SR.fetchCooldownEnv({ closureEligible: true, strategy: 'ARCHIVE', env: {} }) });
  assert.equal(capped.ok, false);
  assert.equal(capped.reason, 'abandoned');
  assert.equal(SR.fetchCooldownEnv({ closureEligible: true, strategy: 'URL_REDISCOVER', env: {} }).GAP_FETCH_COOLDOWN_OVERRIDE, undefined);
  assert.equal(SR.fetchCooldownEnv({ closureEligible: true, strategy: 'ARCHIVE', env: { GAP_SETTLED_FIXED_GAP_DISABLED: '1' } }).GAP_FETCH_COOLDOWN_OVERRIDE, undefined);
});
