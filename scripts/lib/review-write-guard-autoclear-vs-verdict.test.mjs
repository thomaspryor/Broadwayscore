// BRO-8620 class guard: the push-time restore must not honor a fresh auto-clear
// breadcrumb when the committed copy holds a live unanimous ensemble verdict.
// Shapes copied from the real incident (dick-whittington-adults-only-off-west-end-2026/
// beyondthecurtain--unknown.json, review-texts 74a477f45be committed vs 42bb0bea61b pushed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isIntentionalClear } = require('./review-write-guard.js');
const { classifyAutoclearVsEnsemble } = require('./autoclear-vs-ensemble-scan.js');

const today = new Date().toISOString().split('T')[0];
const committedVerdict = (over = {}) => ({
  wrongProduction: true, wrongProductionProvenance: 'content',
  rejectedAt: '2026-11-29T16:40:04.323Z', rejectedBy: 'ensemble-scoreability-check',
  rejectionReason: 'wrong_production', rejectionAgreeCount: 3,
  rejectionReasoning: 'claude: x; openai: y; gemini: z', ...over,
});
const staleLocal = (over = {}) => ({
  url: 'https://www.beyondthecurtain.co.uk/2026/11/x.html',
  wrongProductionAutoCleared: 'rebuild: UK URL on London show (www.beyondthecurtain.co.uk)',
  wrongProductionAutoClearedAt: today, ...over,
});

test('fresh wrongProduction auto-clear over a committed unanimous ensemble verdict is NOT an intentional clear', () => {
  for (const f of ['wrongProduction', 'wrongProductionNote']) {
    assert.equal(isIntentionalClear(f, staleLocal(), committedVerdict()), false, f);
  }
});

test('same fresh auto-clear with NO committed verdict is still honored (the BRO-2444 path)', () => {
  const committed = { wrongProduction: true, wrongProductionNote: 'Cross-market: US outlet' };
  assert.equal(isIntentionalClear('wrongProduction', staleLocal(), committed), true);
});

test('committed verdict exemptions still honor the clear (stale-url-rewrite, pre-context recheck, human override)', () => {
  assert.equal(isIntentionalClear('wrongProduction', staleLocal(), committedVerdict({
    productionVerdictRecheckedAt: '2026-11-30T00:00:00.000Z' })), true, 'rechecked verdict');
  assert.equal(isIntentionalClear('wrongProduction', staleLocal({ wrongProductionManualClear: true }), committedVerdict()), true, 'human manual clear on local');
});

test('wrongShow: fresh auto-clear over a committed unanimous wrong_show verdict is refused', () => {
  const committed = { wrongShow: true, rejectedAt: '2026-11-29T16:40:04.323Z', rejectedBy: 'ensemble-scoreability-check',
    rejectionReason: 'wrong_show', rejectionAgreeCount: 2 };
  const local = { wrongShowAutoCleared: 'rebuild: uk url', wrongShowAutoClearedAt: today };
  for (const f of ['wrongShow', 'wrongShowNote', 'wrongShowReason']) assert.equal(isIntentionalClear(f, local, committed), false, f);
  assert.equal(isIntentionalClear('wrongShow', local, { wrongShow: true }), true);
});

test('parity: whatever the scan calls a violation, the restore refuses (cannot drift)', () => {
  const merged = { ...committedVerdict(), wrongProduction: undefined, ...staleLocal() };
  const scan = classifyAutoclearVsEnsemble(merged, { reason: 'wrong_production', autoClearedField: 'wrongProductionAutoCleared', flagField: 'wrongProduction' });
  assert.equal(scan.isViolation, true);
  assert.equal(isIntentionalClear('wrongProduction', staleLocal(), committedVerdict()), false);
});

test('a recheck stamp / OB-exempt marker present only on the incoming record still exempts the clear', () => {
  assert.equal(isIntentionalClear('wrongProduction', staleLocal({ productionVerdictRecheckedAt: '2026-12-01T00:00:00.000Z' }), committedVerdict()), true);
});

test('restore-protected-fields: a `false` auto-clear over a committed ensemble verdict is restored to true; without a verdict it stays false', async () => {
  const { reconcileProtectedFields: restoreProtectedFields } = require('./restore-protected-fields.js');
  assert.equal(typeof restoreProtectedFields, 'function');
  const local = { ...staleLocal(), wrongProduction: false };
  const r1 = restoreProtectedFields(local, committedVerdict(), null);
  assert.equal(local.wrongProduction, true, JSON.stringify(r1));
  const local2 = { ...staleLocal(), wrongProduction: false };
  restoreProtectedFields(local2, { wrongProduction: true }, null);
  assert.equal(local2.wrongProduction, false);
});
