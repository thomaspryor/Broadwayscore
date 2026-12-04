import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { resolveRecoveredExpressAlerts } = require('./express-retry-alert-recovery');

test('resolves only the recovered open show, leaving thin and missing shows alone', () => {
  const conditions = Object.fromEntries(['good', 'thin', 'missing'].map(id => [`express-retry-still-thin:${id}`, { status: 'open' }]));
  conditions['other:good'] = { status: 'open' };
  const calls = [];
  const result = resolveRecoveredExpressAlerts({
    conditions,
    loadShow: id => id === 'missing' ? null : { id },
    loadReviewFiles: id => id === 'good' ? [{ contentTier: 'complete', fullText: 'x'.repeat(300) }] : [],
    resolveCondition: key => { calls.push(key); return true; },
  });
  assert.deepEqual(result, ['express-retry-still-thin:good']);
  assert.deepEqual(calls, result);
});

test('a raised ledger key is resolved by the real router', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'express-recovery-'));
  const ledgerPath = path.join(dir, 'ledger.json');
  const old = process.env.ALERT_LEDGER_PATH;
  process.env.ALERT_LEDGER_PATH = ledgerPath;
  try {
    const key = 'express-retry-still-thin:good';
    fs.writeFileSync(ledgerPath, JSON.stringify({ conditions: { [key]: { status: 'open' } } }));
    const router = require('./owner-alert-router');
    resolveRecoveredExpressAlerts({
      conditions: router.loadLedger().conditions,
      loadShow: () => ({ id: 'good' }),
      loadReviewFiles: () => [{ contentTier: 'complete', fullText: 'x'.repeat(300) }],
      resolveCondition: router.resolveCondition,
    });
    assert.equal(JSON.parse(fs.readFileSync(ledgerPath)).conditions[key].status, 'resolved');
  } finally {
    if (old === undefined) delete process.env.ALERT_LEDGER_PATH;
    else process.env.ALERT_LEDGER_PATH = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
