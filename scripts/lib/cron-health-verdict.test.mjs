import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { cronHealthVerdict, needsOlderRuns, failedServicesSuffix } = require('./cron-health-verdict.js');

const NOW = Date.parse('2026-11-28T11:00:00Z');
const hoursAgo = (iso) => (NOW - Date.parse(iso)) / 3600000;
const formatAge = (h) => `${Math.round(h)}h`;
const cron = { name: 'Collect Review Texts', maxHours: 36 };
const v = (runs, c = cron) => cronHealthVerdict(runs, c, hoursAgo, formatAge);

// 1. The false alarm: newest run in flight, green run 40 min earlier -> pass.
let r = v([
  { createdAt: '2026-11-28T10:30:00Z', conclusion: null },
  { createdAt: '2026-11-28T10:20:00Z', conclusion: 'success' },
]);
assert.strictEqual(r.status, 'pass', JSON.stringify(r));
assert.strictEqual(r.name, 'Cron: Collect Review Texts');

// 2. In flight, nothing green inside the window -> still a baseline warn.
r = v([
  { createdAt: '2026-11-28T10:30:00Z', conclusion: null },
  { createdAt: '2026-11-26T10:00:00Z', conclusion: 'success' }, // 49h ago
]);
assert.strictEqual(r.status, 'warn');
assert.match(r.message, /still running/);

// 3. Stale newest run -> error regardless.
r = v([{ createdAt: '2026-11-26T10:00:00Z', conclusion: 'success' }]);
assert.strictEqual(r.status, 'error');

// 4. Cancelled head with recent success -> pass (unchanged behaviour).
r = v([
  { createdAt: '2026-11-28T10:30:00Z', conclusion: 'cancelled' },
  { createdAt: '2026-11-28T09:00:00Z', conclusion: 'success' },
]);
assert.strictEqual(r.status, 'pass');

// 5. Failed head, no success -> fix-now `Cron failed:` row (unchanged).
r = v([
  { createdAt: '2026-11-28T10:30:00Z', conclusion: 'failure' },
  { createdAt: '2026-11-28T09:00:00Z', conclusion: 'failure' },
]);
assert.strictEqual(r.name, 'Cron failed: Collect Review Texts');

// 6. No runs -> warn.
assert.strictEqual(v([]).status, 'warn');

// 7. Codex P1: in flight on top of a failure must NOT pass, even with an older success.
r = v([
  { createdAt: '2026-11-28T10:30:00Z', conclusion: null },
  { createdAt: '2026-11-28T09:00:00Z', conclusion: 'failure' },
  { createdAt: '2026-11-28T08:00:00Z', conclusion: 'success' },
]);
assert.strictEqual(r.status, 'warn', JSON.stringify(r));

// 8. In flight, cancelled casualty, then success -> pass.
r = v([
  { createdAt: '2026-11-28T10:30:00Z', conclusion: null },
  { createdAt: '2026-11-28T10:10:00Z', conclusion: 'cancelled' },
  { createdAt: '2026-11-28T09:00:00Z', conclusion: 'success' },
]);
assert.strictEqual(r.status, 'pass', JSON.stringify(r));

// 9. In flight, cancelled, then failure -> warn.
r = v([
  { createdAt: '2026-11-28T10:30:00Z', conclusion: null },
  { createdAt: '2026-11-28T10:10:00Z', conclusion: 'cancelled' },
  { createdAt: '2026-11-28T09:00:00Z', conclusion: 'failure' },
]);
assert.strictEqual(r.status, 'warn', JSON.stringify(r));

// 10. In flight with only cancelled / in-flight history -> warn, never a crash.
r = v([
  { createdAt: '2026-11-28T10:30:00Z', conclusion: null },
  { createdAt: '2026-11-28T10:10:00Z', conclusion: 'cancelled' },
  { createdAt: '2026-11-28T10:00:00Z', conclusion: null },
]);
assert.strictEqual(r.status, 'warn', JSON.stringify(r));

// 11. In flight, latest finished is a success older than maxHours -> warn.
r = v([
  { createdAt: '2026-11-28T10:30:00Z', conclusion: null },
  { createdAt: '2026-11-26T10:00:00Z', conclusion: 'success' },
]);
assert.strictEqual(r.status, 'warn', JSON.stringify(r));

// 12. The Jan 1 2027 Rebuild Reviews page: five runs, none of which ended on its
// own. That page alone reads as a problem; it must ask for older runs, and with
// them the green run from 20 minutes earlier settles it.
const busy = [
  { createdAt: '2026-11-28T10:43:00Z', conclusion: null },
  { createdAt: '2026-11-28T10:35:00Z', conclusion: 'cancelled' },
  { createdAt: '2026-11-28T10:21:00Z', conclusion: null },
  { createdAt: '2026-11-28T10:06:00Z', conclusion: 'cancelled' },
  { createdAt: '2026-11-28T10:02:00Z', conclusion: 'cancelled' },
];
assert.strictEqual(v(busy).status, 'warn');
assert.strictEqual(needsOlderRuns(busy, 5), true);
r = v([...busy, { createdAt: '2026-11-28T09:47:00Z', conclusion: 'success' }]);
assert.strictEqual(r.status, 'pass', JSON.stringify(r));

// 13. A page with a run that ended on its own, or a short page (no more runs
// exist), needs no second read.
assert.strictEqual(needsOlderRuns([...busy.slice(1), { conclusion: 'failure' }], 5), false);
assert.strictEqual(needsOlderRuns([...busy.slice(1), { conclusion: 'success' }], 5), false);
assert.strictEqual(needsOlderRuns(busy.slice(0, 3), 5), false);

// 14. The caller really widens the page (health-check.js is the only reader).
const src = require('node:fs').readFileSync(new URL('../health-check.js', import.meta.url), 'utf8');
assert.match(src, /needsOlderRuns\(runs, 5\)\) runs = readRuns\(100\)/);

// 15. A failed service is named, the newest failed check first; closed alerts are not.
assert.strictEqual(failedServicesSuffix({ conditions: {
  'secrets-health:Vercel': { status: 'open', lastSeen: '2026-12-01T00:00:00Z' },
  'secrets-health:Sentry+Resend': { status: 'open', lastSeen: '2027-01-01T00:00:00Z' },
  'secrets-health:OpenAI': { status: 'resolved', lastSeen: '2027-01-02T00:00:00Z' },
} }), ': Sentry, Resend');
assert.strictEqual(failedServicesSuffix({ conditions: {} }), '');
assert.strictEqual(failedServicesSuffix(null), '');

// 16. The email line names the key and never guesses "may be expiring".
const { plainHealthLine } = require('./autonomous-email-render.js');
assert.strictEqual(plainHealthLine('Secrets: health', 'Last check FAILED (1h ago): Sentry'), 'One of our service accounts failed its check (Sentry)');
assert.strictEqual(plainHealthLine('Secrets: health', 'Last check FAILED (1h ago)'), 'One of our service accounts failed its check');

console.log('cron-health-verdict: 16/16 passed');
