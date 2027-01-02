import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const queueTitle = 'Overdue P0/P1 queue: 1 P0 older than 24h, 12 P1 older than 7d';
const capTitle = 'Linear board near its free-plan issue cap';

function harness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'priority-alert-'));
  const env = {
    ALERT_LEDGER_PATH: path.join(dir, 'ledger.json'),
    ALERT_DIGEST_QUEUE_PATH: path.join(dir, 'queue.json'),
    ALERT_ATTEMPTS_LOG_PATH: path.join(dir, 'attempts.jsonl'),
  };
  const priorEnv = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  const saved = new Map();
  const calls = [];
  function stub(name, exports) {
    const id = require.resolve(`../../scripts/lib/${name}.js`);
    saved.set(id, require.cache[id]);
    require.cache[id] = { id, filename: id, loaded: true, exports };
  }
  stub('linear-client', {
    searchIssues: async () => { calls.push('search'); return null; },
    getIssue: async () => { calls.push('read'); return { state: { type: 'completed' }, completedAt: '2026-01-01' }; },
  });
  stub('linear-issue-create', {
    createLinearIssue: async () => { calls.push('create'); return { issue: { id: 'fixture-id', identifier: 'BRO-999' }, mode: 'park' }; },
    isUsageLimitExceeded: () => false,
  });
  stub('discord-notify', { sendAlert: async () => { calls.push('email'); return true; } });
  const id = require.resolve('../../scripts/lib/owner-alert-router.js');
  saved.set(id, require.cache[id]);
  delete require.cache[id];
  t.after(() => {
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    for (const [key, value] of saved) {
      if (value === undefined) delete require.cache[key]; else require.cache[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return {
    router: require(id), calls,
    seed(key, existing) { fs.writeFileSync(env.ALERT_LEDGER_PATH, JSON.stringify({ conditions: { [key]: existing } })); },
    queued() { return JSON.parse(fs.readFileSync(env.ALERT_DIGEST_QUEUE_PATH, 'utf8')); },
  };
}

for (const [key, title, decision] of [
  ['priority-queue:overdue', queueTitle, false],
  ['linear:issue-cap', capTitle, true],
]) {
  for (const scenario of ['new', 'count', 'age', 'closed-tracker']) {
    test(`${key}: ${scenario} stays visible without any tracker API call`, async t => {
      const h = harness(t);
      const now = Date.now();
      if (scenario !== 'new') h.seed(key, {
        status: 'open', notifyCount: scenario === 'age' ? 1 : 89,
        firstSeen: new Date(now - 30 * 86400000).toISOString(),
        lastSeen: new Date(now - 21 * 3600000).toISOString(),
        lastNotifiedAt: new Date(now - 21 * 3600000).toISOString(),
        ...(scenario === 'closed-tracker' ? { linearIdentifier: 'BRO-5613' } : {}),
      });
      const result = await h.router.routeAlert({ conditionKey: key, title, description: title,
        disposition: 'digest', cooldownHours: 20, decision, decisionPrompt: decision ? `${title}: choose a plan` : undefined });
      assert.equal(result.action, 'digest');
      assert.deepEqual(h.calls, []);
      const queued = h.queued();
      assert.equal(queued.length, 1);
      assert.equal(queued[0].title, title);
      assert.equal(queued[0].noTracker, true);
      const { planAutofix, keepDecisionQueued } = require('../../scripts/lib/digest-autofix.js');
      const plan = planAutofix({ queued, today: '2027-01-02' });
      assert.equal(plan[0].state, decision ? 'decision' : 'info');
      assert.equal(plan[0].taskId, null);
      assert.equal(keepDecisionQueued(queued, plan).length, 1);
    });
  }
}

test('explicit noTracker also prevents auto filing and deferred filing', async t => {
  const h = harness(t);
  for (const deferFilingHours of [undefined, 72]) {
    const key = `fixture:no-tracker:${deferFilingHours}`;
    const result = await h.router.routeAlert({ conditionKey: key, title: 'Fixture summary',
      disposition: 'auto', noTracker: true, deferFilingHours });
    assert.equal(result.action, 'digest');
    assert.equal(h.queued().find(q => q.conditionKey === key).noTracker, true);
  }
  assert.deepEqual(h.calls, []);
});

test('ordinary alerts still escalate by count and age; info alone is not a noTracker opt-out', t => {
  const { router } = harness(t);
  const now = Date.now();
  assert.equal(router.decideDigestEscalation({ conditionKey: 'fixture:repair', notifyCount: 90, now }).action, 'promote');
  assert.equal(router.decideDigestEscalation({ conditionKey: 'fixture:repair', notifyCount: 1, now,
    existing: { status: 'open', firstSeen: new Date(now - 8 * 86400000).toISOString() } }).action, 'promote');
  assert.equal(router.decideDigestEscalation({ conditionKey: 'fixture:receipt', notifyCount: 90, now, noTracker: true }).action, 'normal');
});

test('legacy digest rows and parked cards cannot dispatch aggregate metrics', () => {
  const { planAutofix } = require('../../scripts/lib/digest-autofix.js');
  const { selectDrainCandidates } = require('../../scripts/lib/linear-drain-parked.js');
  const rows = [queueTitle, `BSC Daily: ${queueTitle}`, capTitle, 'Repair a broken queue checker'];
  const queued = rows.map(title => ({ title, description: title }));
  assert.deepEqual(planAutofix({ queued, today: '2027-01-02' }).map(r => r.state), ['info', 'info', 'info', 'needs-card']);
  const issues = rows.map((title, i) => ({ identifier: `BRO-${100 + i}`, title, priority: 2,
    state: { type: 'backlog' }, description: 'PARKED: Auto-filed by owner-alert-router\n\n## Acceptance criteria\nVERIFY: node --test tests/unit/priority-queue-alert-no-card.test.mjs' }));
  assert.deepEqual(selectDrainCandidates(issues).map(i => i.identifier), ['BRO-103']);
  // The condition marker also protects a renamed old tracker.
  issues[0].title = 'Renamed summary';
  issues[0].description += '\n[conditionKey:priority-queue:overdue]';
  assert.deepEqual(selectDrainCandidates(issues).map(i => i.identifier), ['BRO-103']);
});

test('noTracker preserves cooldown and resolution without filing on recurrence', async t => {
  const h = harness(t);
  const opts = { conditionKey: 'priority-queue:overdue', title: queueTitle, disposition: 'digest', cooldownHours: 20 };
  assert.equal((await h.router.routeAlert(opts)).action, 'digest');
  assert.equal((await h.router.routeAlert(opts)).action, 'silent');
  h.router.resolveCondition(opts.conditionKey);
  assert.equal((await h.router.routeAlert(opts)).action, 'digest');
  assert.equal(h.queued().length, 1);
  assert.deepEqual(h.calls, []);
});

test('ordinary info digest still files a tracker when it reaches the threshold', async t => {
  const h = harness(t);
  const conditionKey = 'fixture:actionable';
  h.seed(conditionKey, { status: 'open', notifyCount: 89, lastSeen: new Date().toISOString() });
  const result = await h.router.routeAlert({ conditionKey, title: 'Actionable fixture', disposition: 'digest', info: true });
  assert.equal(result.action, 'auto');
  assert.ok(h.calls.includes('create'));
});

test('shared worker policy recognizes renamed trackers without hiding a repair task discussing the alert', () => {
  const { headlessUnfitReason } = require('../../scripts/lib/cloud-worker-pick.js');
  const { isNoTrackerAlert } = require('../../scripts/lib/alert-tracker-policy.js');
  for (const title of [queueTitle, capTitle, `BSC Daily: ${queueTitle}`]) {
    assert.equal(headlessUnfitReason({ title, description: '' }), 'aggregate-metric');
  }
  assert.equal(isNoTrackerAlert({ title: 'Repair escalation', description: 'Change the [conditionKey:priority-queue:overdue] alert routing.' }), false);
  assert.equal(isNoTrackerAlert({ title: 'Renamed tracker', description: '[conditionKey:priority-queue:overdue]' }), true);
});
