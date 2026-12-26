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

test('evaluate sweeps only its own show after the --show check; hourly dispatch-due has no review texts and does not sweep', () => {
  const source = readFileSync(new URL('../express-retry-queue.js', import.meta.url), 'utf8');
  const body = (name) => source.slice(source.indexOf(`async function ${name}(`));
  const evaluate = body('cmdEvaluate');
  assert.ok(evaluate.indexOf('sweepStillThinAlerts(showId);') > evaluate.indexOf('--show is required'));
  const due = body('cmdDispatchDue');
  assert.ok(!due.slice(0, due.indexOf('\nasync function ') > 0 ? due.indexOf('\nasync function ') : undefined).includes('sweepStillThinAlerts'));
  const fn = source.slice(source.indexOf('function sweepStillThinAlerts'), source.indexOf('async function cmdEvaluate'));
  assert.match(fn, /try \{[\s\S]*recoverStillThinAlerts\(\{[\s\S]*\} catch/);
  assert.match(fn, /express-retry-still-thin:\$\{showId\}/);
});

test('a show whose review directory is missing is never resolved', () => {
  const calls = [];
  const resolved = recoverStillThinAlerts({
    conditions: { 'express-retry-still-thin:x': { status: 'open' } },
    loadShow: id => ({ id }),
    loadReviews: () => null,
    resolveCondition: key => { calls.push(key); return true; },
  });
  assert.deepEqual(resolved, []);
  assert.deepEqual(calls, []);
});
