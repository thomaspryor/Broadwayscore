import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { recoverStillThinAlerts } = require('./express-retry-alert-recovery');
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));

test('rechecks open Express incidents and resolves only verified green coverage', () => {
  const calls = [];
  const conditions = Object.fromEntries(['green', 'thin', 'missing', 'broken'].map(id => [`express-retry-still-thin:${id}`, { status: 'open' }]));
  conditions['other:green'] = { status: 'open' };
  conditions['express-retry-still-thin:closed'] = { status: 'resolved' };
  const resolved = recoverStillThinAlerts({
    conditions,
    loadShow: id => id === 'missing' ? null : { id },
    loadReviews: id => {
      if (id === 'broken') throw new Error('unreadable');
      return id === 'green' ? [{ contentTier: 'complete', fullText: 'x'.repeat(300) }] : [];
    },
    resolveCondition: key => { calls.push(key); return true; },
  });
  assert.deepEqual(calls, ['express-retry-still-thin:green']);
  assert.deepEqual(resolved, calls);
});

test('sweep runs in dispatch-due before due retries, and in evaluate, and never throws', () => {
  const source = readFileSync(new URL('../express-retry-queue.js', import.meta.url), 'utf8');
  const body = (name) => source.slice(source.indexOf(`async function ${name}(`));
  const due = body('cmdDispatchDue');
  assert.ok(due.indexOf('sweepStillThinAlerts();') > -1);
  assert.ok(due.indexOf('sweepStillThinAlerts();') < due.indexOf('selectDueRetries('));
  assert.ok(body('cmdEvaluate').indexOf('sweepStillThinAlerts();') > -1);
  const fn = source.slice(source.indexOf('function sweepStillThinAlerts'), source.indexOf('async function cmdEvaluate'));
  assert.match(fn, /try \{[\s\S]*recoverStillThinAlerts\(\{[\s\S]*\} catch/);
});
