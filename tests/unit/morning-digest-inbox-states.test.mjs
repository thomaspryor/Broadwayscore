// BRO-9642: the morning digest reads inbox cards' Linear states so it only says "a worker is
// fixing it" when one is. Kept apart from morning-digest-action.test.mjs, whose HTML tests read
// the live board ledger (live-data-lane); this file reads no data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

test('inbox card states query identifiers individually, deduplicate, and cap at twelve', async () => {
  const { fetchInboxCardStates } = require('../../scripts/send-morning-digest.js');
  const calls = [];
  const data = { problems: Array.from({ length: 12 }, (_, i) => ({ card: `BRO-${i + 1}` })), earlier: { problems: [{ card: 'BRO-1' }, { card: 'BRO-13' }] } };
  const states = await fetchInboxCardStates(data, async (query, vars) => {
    assert.match(query, /issue\(id: \$id\)/);
    calls.push(vars.id);
    return { issue: { identifier: vars.id, state: { type: 'started' } } };
  });
  assert.equal(calls.length, 12);
  assert.equal(states['BRO-1'], 'started');
  assert.equal(states['BRO-13'], undefined);
  // One failed read keeps the other cards' states (allSettled); every read failing throws.
  const partial = await fetchInboxCardStates(data, async (q, vars) => { if (vars.id === 'BRO-2') throw new Error('offline'); return { issue: { identifier: vars.id, state: { type: 'started' } } }; });
  assert.equal(partial['BRO-1'], 'started');
  assert.equal(partial['BRO-2'], undefined);
  await assert.rejects(fetchInboxCardStates(data, async () => { throw new Error('offline'); }), /offline/);
});
