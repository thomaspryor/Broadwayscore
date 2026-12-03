// Pins the gap-recovery nightly plist's spend caps so they cannot drift apart
// (2026-12-03 review): URL_FIND's own search cap must not exceed the run's
// search budget, and worst-case search spend stays near the owner-approved
// ~$10/month.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLIST = process.env.GAP_NIGHTLY_PLIST
  || path.join(path.dirname(fileURLToPath(import.meta.url)), '../launchd/com.broadwayscore.gap-recovery-nightly.plist');

function plistEnv(text) {
  const env = {};
  for (const m of text.matchAll(/<key>([A-Z_]+)<\/key>\s*<string>([^<]*)<\/string>/g)) env[m[1]] = m[2];
  return env;
}
const env = plistEnv(fs.readFileSync(PLIST, 'utf8'));
const n = (k) => Number(env[k]);

test('nightly plist caps are positive integers', () => {
  for (const k of ['GAP_RECOVERY_NIGHTLY_CEILING', 'SERP_QUERY_BUDGET', 'BD_REQ_BUDGET', 'TIME_BUDGET_MIN']) {
    assert.ok(Number.isInteger(n(k)) && n(k) > 0, `${k} must be a positive integer, got ${env[k]}`);
  }
});

test('URL_FIND search cap never exceeds the run search budget', () => {
  if (env.GAP_URL_FIND_SERP_MAX == null) return;
  assert.ok(n('GAP_URL_FIND_SERP_MAX') <= n('SERP_QUERY_BUDGET'),
    `GAP_URL_FIND_SERP_MAX ${env.GAP_URL_FIND_SERP_MAX} > SERP_QUERY_BUDGET ${env.SERP_QUERY_BUDGET}`);
});

test('worst-case nightly search spend stays within the approved budget', () => {
  // Scrapingdog search: up to 10 credits a query at $0.00009 a credit
  // (scripts/lib/provider-pricing.js); Bright Data $0.0015 a request.
  const monthly = (n('SERP_QUERY_BUDGET') * 10 * 0.00009 + n('BD_REQ_BUDGET') * 0.0015) * 30;
  assert.ok(monthly <= 15, `worst case $${monthly.toFixed(2)}/month exceeds the ~$10/month approval`);
});

test('auto-raise hard max (BRO-8735), when set, is not below the configured ceiling', () => {
  if (env.GAP_RECOVERY_NIGHTLY_CEILING_MAX == null) return;
  assert.ok(n('GAP_RECOVERY_NIGHTLY_CEILING_MAX') >= n('GAP_RECOVERY_NIGHTLY_CEILING'),
    `GAP_RECOVERY_NIGHTLY_CEILING_MAX ${env.GAP_RECOVERY_NIGHTLY_CEILING_MAX} < GAP_RECOVERY_NIGHTLY_CEILING ${env.GAP_RECOVERY_NIGHTLY_CEILING}`);
});
