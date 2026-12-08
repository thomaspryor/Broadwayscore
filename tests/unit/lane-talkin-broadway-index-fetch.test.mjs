// BRO-8876: Talkin' Broadway index reads. A pre-embargo deferral is not a failed read; a real failure still throws.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { talkinBroadwayAdapter } = require('../../scripts/lib/opening-night-lane/discovery.js');
const { CALLER_ALLOWANCES, callerAllowance } = require('../../scripts/lib/browserbase-caps.js');

const show = { id: 's', title: 'Maria Stuarda', openingDate: '2026-12-06' };
const mk = () => talkinBroadwayAdapter({ directProbeEveryMs: 1e12, hotProbeEveryMs: 1e12 });

test('every index failing with a real error still raises the source failure', async () => {
  const fetchText = async () => { throw new Error('Direct fetch failed: 403'); };
  await assert.rejects(mk().discover({ show, fetchText }), /every Talkin' Broadway index failed/);
});

test('indexes deferred by the pre-embargo window are not a source failure', async () => {
  const fetchText = async () => { const e = new Error('deferred'); e.laneDeferred = true; throw e; };
  assert.deepEqual(await mk().discover({ show, fetchText }), []);
});

test('lane Browserbase allowance covers three parallel press nights', () => {
  assert.ok(callerAllowance('opening-night-lane', { now: new Date('2026-12-07T00:00:00Z') }) >= 16);
  assert.ok(CALLER_ALLOWANCES['opening-night-lane']);
});

test('one deferred index plus one real failure is not "every index failed" (the deferred one is retried next pass)', async () => {
  const fetchText = async (u) => { if (u.includes('/ob/')) { const e = new Error('deferred'); e.laneDeferred = true; throw e; } throw new Error('Direct fetch failed: 403'); };
  assert.deepEqual(await mk().discover({ show, fetchText }), []);
});
