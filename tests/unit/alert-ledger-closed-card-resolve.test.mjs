import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

// BRO-10308: rows whose card was canceled, or whose family has no quiet rule, stayed open forever.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alert-closed-card-'));
const ledgerPath = path.join(tmp, 'ledger.json');
process.env.ALERT_LEDGER_PATH = ledgerPath;
process.env.ALERT_DIGEST_QUEUE_PATH = path.join(tmp, 'digest.json');
process.env.ALERT_ATTEMPTS_LOG_PATH = path.join(tmp, 'attempts.jsonl');
const require = createRequire(import.meta.url);
const router = require('../../scripts/lib/owner-alert-router.js');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const nowMs = Date.parse('2026-10-15T12:00:00Z');
const row = (hours, extra = {}) => ({ status: 'open', lastSeen: new Date(nowMs - hours * 3600000).toISOString(), notifyCount: 4, ...extra });
const seed = (conditions) => fs.writeFileSync(ledgerPath, JSON.stringify({ conditions }));
const month = router.CLOSED_CARD_QUIET_HOURS;
const sweep = () => router.resolveAbsentConditions({
  nowMs,
  getIssueFn: async (id) => {
    if (id === 'missing') return null;
    if (id === 'error') throw new Error('offline');
    return { state: { type: id } };
  },
});

test('a closed card and a quiet month resolve a row of any family, and the card pointer stays', async () => {
  const keys = ['health-check:Audience coverage: open-show gaps', 'push-ledger-revert:main:sha', 'rebuild-drops:abc', 'future-family:x'];
  for (const state of ['canceled', 'completed']) {
    seed(Object.fromEntries(keys.map((k) => [k, row(month + 1, { linearIdentifier: state })])));
    assert.deepEqual((await sweep()).sort(), [...keys].sort(), state);
    assert.equal(router.loadLedger().conditions['rebuild-drops:abc'].linearIdentifier, state);
    assert.equal(router.loadLedger().conditions['rebuild-drops:abc'].resolveReason, `card ${state}, quiet 30 days`);
  }
});

test('an open, missing or unreadable card, a shorter silence, no card, or a spend alert keeps the row open', async () => {
  seed({
    ...Object.fromEntries(['started', 'unstarted', 'backlog', 'missing', 'error'].map((s) => [`rebuild-drops:${s}`, row(month * 3, { linearIdentifier: s })])),
    'rebuild-drops:recent': row(month, { linearIdentifier: 'canceled' }),
    'health-check:recent': row(month, { linearIdentifier: 'canceled' }),
    'push-ledger-revert:main:nocard': row(month * 3),
    'provider-spend:overspend': row(month * 3, { linearIdentifier: 'completed' }),
  });
  assert.deepEqual(await sweep(), []);
});

test('one-off notices resolve after two quiet weeks', async () => {
  const keys = ['regional-go-live:show', 'welcome-email:rejected:ab12', 'bot-fingerprint:Windows|Chrome|945', 'owner-decisions:new'];
  seed(Object.fromEntries(keys.map((k) => [k, row(336)])));
  assert.deepEqual(await sweep(), []);
  seed({ ...Object.fromEntries(keys.map((k) => [k, row(337)])), 'welcome-email:failed': row(1000), 'cron-fire-rate:live.yml': row(1000) });
  assert.deepEqual((await sweep()).sort(), [...keys].sort());
});

test('cron rows clear only for a workflow whose file is gone', () => {
  const { deletedWorkflowKeys } = require('../../scripts/check-cron-fire-rate.js');
  const conditions = {
    'cron-fire-rate:gone.yml': row(1), 'cron-cancelled:gone.yml': row(1), 'cron-fire-rate:live.yml': row(5000),
    'cron-fire-rate:old.yml': row(1, { status: 'resolved' }), 'cron-health:gone.yml': row(1),
  };
  assert.deepEqual(deletedWorkflowKeys(conditions, (f) => f === 'live.yml'), ['cron-fire-rate:gone.yml', 'cron-cancelled:gone.yml']);
});

test('the direct-sender check clears its own alert when the inventory is clean', () => {
  const src = fs.readFileSync(new URL('../../scripts/monitor-scheduled-email-count.js', import.meta.url), 'utf8');
  assert.match(src, /!DRY_RUN && inventory\.ok\) \{[\s\S]{0,200}resolveCondition\('alert-sender-direct-bypass'/);
});
