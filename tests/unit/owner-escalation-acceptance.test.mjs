// BRO-8947: the acceptance check counts open owner asks the rules call not the owner's, and ignores owner asks and answered ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { flaggedAsks } = require('../../scripts/owner-escalation-acceptance.js');

const card = (identifier, description, comments = []) => ({ identifier, title: identifier, description, createdAt: '2026-12-08T00:00:00Z', priority: 3, labels: { nodes: [] }, comments: { nodes: comments.map((body, i) => ({ body, createdAt: `2026-12-09T0${i}:00:00Z` })) } });
const TECH = ['DECISION NEEDED: Keep "Fix the nightly Mac cron" waiting for you, or close it?', 'Why this is your call: it waits on something only you can give (needs the Mac to run it).', 'Option A - keep it: it stays parked / it keeps sitting on the board.', 'Option B - close it: the board gets lighter / the work is dropped.', 'My recommendation: B.', 'Default: it stays parked.'].join('\n');
const OWNER = ['DECISION NEEDED: Send the drafted email to the 12 critics from your own address?', 'Why this is your call: it is an email to real people under your name.', 'Option A - send it: critics hear from us / they may not reply.', 'Option B - hold it: nothing goes out / no outreach this week.', 'My recommendation: A.', 'Default: nothing goes out.'].join('\n');
const env = {};

test('acceptance: a technical open ask is flagged, an owner ask is not', () => {
  const f = flaggedAsks([card('BRO-1', TECH), card('BRO-2', OWNER)], { env });
  assert.deepEqual(f.map((x) => x.identifier), ['BRO-1']);
});

test('acceptance: an ask cleared by an OWNER-CLEARED comment is not counted', () => {
  assert.equal(flaggedAsks([card('BRO-1', TECH, ['OWNER-CLEARED: decided B, kept parked.'])], { env }).length, 0);
});

test('acceptance: kill switch makes it count nothing instead of crashing', () => {
  assert.doesNotThrow(() => flaggedAsks([card('BRO-1', TECH)], { env: { OWNER_ESCALATION_GATE_DISABLED: '1' } }));
});
