import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { analyze } = require('./lib/account-retention-health-check.js');
const { collectNodeUnitTests } = require('./lib/unit-test-collection.js');

test('dispatcher acceptance path is collected by the CI unit batch', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  assert.ok(collectNodeUnitTests(root).includes('scripts/account-retention-health-check.test.mjs'));
});

const event = (user_id, timestamp, extra = {}) => ({ timestamp, event: 'pageview', properties: { user_id, ...extra } });
const input = {
  accounts: [{ id: 'a', created_at: '2026-01-01T12:00:00Z' }, { id: 'b', created_at: '2026-01-01T00:00:00Z' }, { id: 'c', created_at: '2026-02-02T00:00:00Z' }],
  events: [event('a', '2026-01-01T13:00:00Z'), event('a', '2026-01-02T10:00:00Z'), event('a', '2026-01-02T11:00:00Z'), event('a', '2026-02-03T00:00:00Z'), { ...event('a', '2026-01-01T14:00:00Z', { is_new_user: true, context: 'header' }), event: 'sign_in_completed' }, event('b', '2026-01-01T01:00:00Z'), event('c', '2026-02-03T10:00:00Z'), event('unknown', '2026-02-03T10:00:00Z'), event('b', '2026-02-04T00:00:00Z')],
};
test('cohorts, distinct active days, rolling engagement and source segments', () => {
  const original = structuredClone(input);
  const r = analyze(input, '2026-02-03');
  assert.deepEqual(input, original);
  assert.equal(r.accounts, 3);
  assert.deepEqual(r.cohorts[0].day1, { eligible: 2, returned: 1 });
  assert.deepEqual(r.cohorts[0].within7, { eligible: 2, returned: 1 });
  assert.deepEqual(r.cohorts[0].days28to34, { eligible: 0, returned: 0 });
  assert.deepEqual(r.cohorts[1].day1, { eligible: 1, returned: 1 });
  assert.deepEqual(r.activeDaysPerMonth[0], { month: '2026-01', activeAccounts: 2, activeDays: 3, averagePerActiveAccount: 1.5 });
  assert.deepEqual(r.engagement, { dau: 2, wau: 2, mau: 2, dauWau: 1, dauMau: 1, wauMau: 1 });
  assert.deepEqual(r.segments.signupSource, [{ source: 'header', accounts: 1, returned: 1 }, { source: 'unknown', accounts: 2, returned: 1 }]);
  assert.deepEqual(r.segments.behavior, { neverReturned: 1, returned: 2, active3PlusDays: 1 });
});
test('completed retention windows, zero denominators and malformed input', () => {
  const r = analyze(input, '2026-02-04');
  assert.deepEqual(r.cohorts[0].days28to34, { eligible: 2, returned: 2 });
  assert.equal(analyze({ accounts: [], events: [] }, '2026-02-04').engagement.dauMau, null);
  assert.throws(() => analyze(input, '2026-02-30'), /valid UTC date/);
  assert.throws(() => analyze({ accounts: [input.accounts[0], input.accounts[0]], events: [] }, '2026-02-04'), /unique IDs/);
});
