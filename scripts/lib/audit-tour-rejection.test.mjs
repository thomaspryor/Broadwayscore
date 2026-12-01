import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { isUndeclaredTourRejection } = createRequire(import.meta.url)('../audit-tour-leg-venues.js');
const rej = { wrongProduction: true, rejectionReason: 'wrong_production', rejectionReasoning: 'claude: this is a touring production at Oxford' };
test('flags tour rejection on show without tourLegs', () => assert.equal(isUndeclaredTourRejection(rej, {}), true));
test('ignores once tourLegs declared', () => assert.equal(isUndeclaredTourRejection(rej, { tourLegs: [{}] }), false));
test('ignores manual clear', () => assert.equal(isUndeclaredTourRejection({ ...rej, wrongProductionManualClear: true }, {}), false));
test('ignores non-tour reasoning', () => assert.equal(isUndeclaredTourRejection({ ...rej, rejectionReasoning: 'different show' }, {}), false));
test('matches toured/tours', () => {
  assert.equal(isUndeclaredTourRejection({ ...rej, rejectionReasoning: 'it toured nationally' }, {}), true);
  assert.equal(isUndeclaredTourRejection({ ...rej, rejectionReasoning: 'one of many tours' }, {}), true);
});
test('empty tourLegs array still flagged', () => assert.equal(isUndeclaredTourRejection(rej, { tourLegs: [] }), true));
