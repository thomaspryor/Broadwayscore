// BRO-8220: end-to-end routing for the affiliate monitor's provider checks,
// through the REAL owner-alert-router with email (sendAlert) and Linear
// stubbed and every ledger/queue path in a temp dir.
//
// The incident: an Impact HTTP 503 (2026-11-22) emailed the owner
// "Re-authorize the Impact API credentials". The fix splits provider-auth
// (pages) from provider-fetch (digest only) onto separate condition keys,
// because the router mutes repeats by key alone: a shared key would let a
// day-1 outage note silence a day-2 real revocation page for the cooldown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');

function loadWithFakes(t) {
  const tmp = makeTmpDir(t, 'affiliate-routing-test-');
  process.env.ALERT_LEDGER_PATH = path.join(tmp, 'ledger.json');
  // Pre-create it: with no file, loadLedger() seeds from the live tracked
  // ledger, which would make this test depend on bot-committed data.
  fs.writeFileSync(process.env.ALERT_LEDGER_PATH, JSON.stringify({ conditions: {} }));
  process.env.ALERT_DIGEST_QUEUE_PATH = path.join(tmp, 'alert-digest-queue.json');
  process.env.ALERT_ATTEMPTS_LOG_PATH = path.join(tmp, 'alert-router-attempts.jsonl');
  process.env.START_NOW_ROUTER_DISABLED = 'true';
  delete process.env.GITHUB_ACTIONS;
  delete process.env.CI;
  const sent = [];
  const stub = (rel, exports) => {
    const p = require.resolve(rel);
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  stub('./discord-notify.js', { sendAlert: async (opts) => { sent.push(opts); return true; } });
  stub('./linear-issue-create.js', {
    createLinearIssue: async (opts) => ({ issue: { id: 'x', identifier: 'BRO-999', title: opts.title }, mode: 'park' }),
    isUsageLimitExceeded: () => false,
  });
  stub('./linear-client.js', {
    searchIssues: async () => null,
    getTeam: async () => ({ id: 't', states: [] }),
    getIssue: async (id) => ({ identifier: id, state: { type: 'unstarted' } }),
    TEAM_KEY: 'BRO',
    graphql: async () => ({}),
  });
  for (const rel of ['./owner-alert-router.js', '../check-affiliate-health.js']) delete require.cache[require.resolve(rel)];
  const mod = require('../check-affiliate-health.js');
  const ledger = () => {
    const l = JSON.parse(fs.readFileSync(process.env.ALERT_LEDGER_PATH, 'utf8'));
    return l.conditions || l;
  };
  return { ...mod, sent, ledger };
}

const POSTHOG = [{ date: '2026-11-22', clicks: 300, ttClicks: 200 }];
const providerChecks = (runChecks, errors) =>
  runChecks({ impactDaily: [], posthogDaily: POSTHOG, actions: [], errors, asOf: '2026-11-22' })
    .filter((c) => c.key.startsWith('affiliate:provider'));

test('private read context survives classification, including a structured 401 with a network phrase', (t) => {
  const { providerFailure, runChecks, sharedReason } = loadWithFakes(t);
  const err = { response: { status: '401', body: 'discarded' }, message: 'private-canary fetch failed' };
  const failure = providerFailure('impact', err);
  assert.equal(failure.status, 401);
  assert.ok(!JSON.stringify(failure).includes('discarded'));
  const checks = providerChecks(runChecks, [failure]);
  const auth = checks.find((row) => row.key === 'affiliate:provider-auth:impact');
  assert.equal(auth.verdict, 'critical');
  assert.doesNotMatch(sharedReason(auth), /private-canary/);
  const network = providerFailure('impact', { cause: { code: 'ETIMEDOUT' } });
  const outage = providerChecks(runChecks, [network]).find((row) => row.key === 'affiliate:provider-fetch:impact');
  assert.equal(outage.verdict, 'warn');
});

test('shared reasons omit totals and provider text, even for a new check', (t) => {
  const { sharedReason, runChecks } = loadWithFakes(t);
  const rows = runChecks({ impactDaily: [], posthogDaily: POSTHOG, actions: [], errors: [], asOf: '2026-11-22' });
  for (const row of [...rows, { key: 'affiliate:future-check' }]) {
    for (const verdict of ['pass', 'warn', 'critical']) {
      const reason = sharedReason({ ...row, verdict, reason: 'private-example $7876.54' });
      assert.doesNotMatch(reason, /private-example|7876/);
      assert.ok(reason.length > 0);
    }
  }
});

test('the tracked digest has an actionable hint without the private finding', async (t) => {
  const { routeResults, ledger, sent } = loadWithFakes(t);
  const check = { key: 'affiliate:bot-divergence', label: 'Bot click divergence',
    verdict: 'warn', reason: 'private-example 7876 clicks', wantsPage: false };
  await routeResults([check], { asOf: '2026-11-22', shadow: false });
  const queue = fs.readFileSync(process.env.ALERT_DIGEST_QUEUE_PATH, 'utf8');
  assert.match(queue, /Network clicks are high/);
  assert.match(queue, /--dry-run --as-of=2026-11-22/);
  assert.doesNotMatch(queue + JSON.stringify(ledger()), /private-example|7876 clicks/);
  assert.equal(sent.length, 0);
  assert.equal(check.reason, 'private-example 7876 clicks');
});

test('legacy snapshot hints preserve alert priority and omit private numbers', (t) => {
  const { sharedIncident } = loadWithFakes(t);
  const warn = { label: 'Activity', key: 'affiliate:bot-divergence', verdict: 'warn', reason: 'private-canary 3456' };
  const critical = { ...warn, label: 'Handoff', key: 'affiliate:handoff-break', verdict: 'critical' };
  const alert = sharedIncident([warn, critical], true);
  assert.equal(alert.status, 'error');
  assert.equal(alert.message, '1 critical: Handoff [shadow burn-in]');
  assert.match(alert.hint, /Network clicks are low/);
  assert.doesNotMatch(JSON.stringify(alert), /private-canary|3456/);
  assert.equal(sharedIncident([warn], false).status, 'warn');
  assert.equal(sharedIncident([{ ...warn, verdict: 'pass' }], false), null);
});

test('CI retries keep error details private without suppressing retry or recovery', async t => {
  const { fetchWithOneRetry } = loadWithFakes(t);
  const log = t.mock.method(console, 'warn', () => {});
  process.env.GITHUB_ACTIONS = 'true';
  t.after(() => { delete process.env.GITHUB_ACTIONS; });
  let calls = 0;
  const result = await fetchWithOneRetry(async () => {
    if (++calls === 1) throw new Error('HTTP 503 private-canary');
    return 'recovered';
  }, 'impact-actions', { sleep: async () => {} });
  assert.equal(result, 'recovered');
  assert.equal(log.mock.callCount(), 1);
  const message = log.mock.calls[0].arguments.join(' ');
  assert.match(message, /impact-actions.*retrying/);
  assert.doesNotMatch(message, /private-canary/);
});

test('REAL 2026-11-22 503: digest only, no email; a real 401 the next run still emails', async (t) => {
  const { runChecks, routeResults, sent, ledger } = loadWithFakes(t);

  // Day 1: the 2026-11-22 outage.
  await routeResults(providerChecks(runChecks, [{ provider: 'impact', message: 'Impact performance-by-day error: HTTP 503' }]), { asOf: '2026-11-22', shadow: false });
  assert.equal(sent.length, 0, 'an outage must not email the owner');
  assert.equal(ledger()['affiliate:provider-fetch:impact'].disposition, 'digest');

  // Day 2: credentials really revoked. Must page despite day 1's open outage.
  await routeResults(providerChecks(runChecks, [{ provider: 'impact', message: 'Impact performance-by-day error: HTTP 401' }]), { asOf: '2026-11-23', shadow: false });
  assert.equal(sent.length, 1, 'a real revocation must email even right after an outage');
  assert.equal(ledger()['affiliate:provider-auth:impact'].status, 'open');
});

test('an auth incident left open by the old single-key code resolves once a later run proves the login works', async (t) => {
  const { runChecks, routeResults, sent, ledger } = loadWithFakes(t);
  // Old code paged the 503 on the auth key: seed that open incident.
  await routeResults([{ key: 'affiliate:provider-auth:impact', label: 'impact API', verdict: 'critical', reason: 'impact fetch failed: HTTP 503', wantsPage: true }], { asOf: '2026-11-22', shadow: false });
  assert.equal(ledger()['affiliate:provider-auth:impact'].status, 'open');
  const emailsBefore = sent.length;
  // Next run: the report endpoint still 503s but the Actions endpoint (same login) succeeds.
  await routeResults(providerChecks(runChecks, [{ provider: 'impact', message: 'Impact performance-by-day error: HTTP 503' }]), { asOf: '2026-11-23', shadow: false });
  assert.equal(ledger()['affiliate:provider-auth:impact'].status, 'resolved');
  assert.equal(ledger()['affiliate:provider-fetch:impact'].disposition, 'digest');
  assert.equal(sent.length, emailsBefore, 'no new email for the outage');
});

// BRO-9845: once crawlers stop opening our links, Impact's own peak is mostly
// clicks nobody made. The fall must not page as a broken redirect while Impact
// still counts what real visitors click; a real break still does.
test('a fall in Impact clicks is an outage only when Impact also trails real site clicks', (t) => {
  const { runChecks } = loadWithFakes(t);
  const day = (i) => new Date(Date.UTC(2026, 10, 22) - i * 86400000).toISOString().slice(0, 10);
  const run = (recentImpact) => runChecks({
    impactDaily: Array.from({ length: 60 }, (_, i) => ({ date: day(i), clicks: i < 14 ? recentImpact : 300 })),
    posthogDaily: Array.from({ length: 60 }, (_, i) => ({ date: day(i), clicks: 60, ttClicks: 40 })),
    actions: [], errors: [], asOf: day(0),
  });
  const verdict = (checks, key) => checks.find((c) => c.key === key).verdict;
  const crawlersGone = run(40);
  assert.equal(verdict(crawlersGone, 'affiliate:impact-click-collapse'), 'pass');
  assert.equal(verdict(crawlersGone, 'affiliate:bot-divergence'), 'pass');
  // Above the handoff alarm's floor, but most of the tracking is gone.
  assert.equal(verdict(run(16), 'affiliate:handoff-break'), 'pass');
  assert.equal(verdict(run(16), 'affiliate:impact-click-collapse'), 'critical');
  const redirectBroken = run(4);
  assert.equal(verdict(redirectBroken, 'affiliate:impact-click-collapse'), 'critical');
  assert.equal(verdict(redirectBroken, 'affiliate:handoff-break'), 'critical');
});
