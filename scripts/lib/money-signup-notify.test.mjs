import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planNotifications, buildSignupEmail } = require('./money-signup-notify.js');

test('a delayed run reports each signup ordinal without a contradictory current total', () => {
  // The December 16 report described a person with signup_count 1 at ordinal 129
  // when 131 people were in the table. The last two rows are later signups.
  const rows = Array.from({ length: 131 }, (_, i) => ({
    email: `person${i}@example.com`,
    created_at: i < 128 ? '2026-12-14T00:00:00Z' : `2026-12-16T1${i - 128}:00:00Z`,
    signup_count: 1,
  }));
  const plan = planNotifications(rows, { now: '2026-12-16T13:00:00Z' });
  assert.equal(plan.total, 131);
  assert.deepEqual(plan.send.map(({ ordinal }) => ordinal), [129, 130, 131]);
  for (const item of plan.send) {
    const { subject, html } = buildSignupEmail(item, plan.total);
    assert.match(subject, new RegExp(`#${item.ordinal}$`));
    assert.match(html, /<strong>Sign-up count:<\/strong> 1<\/li>/);
    assert.match(html, new RegExp(`<strong>Total sign-ups:</strong> ${item.ordinal}</li>`));
    assert.doesNotMatch(html, /\(131 now\)|Running total:/);
  }
});
