// BRO-5626 step 6: the front door warns on a session card with no safe VERIFY.
// Runs the real exported function (CLAUDE.md 15).
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { missingVerifyReason, MISSING_VERIFY_MESSAGE } = require('../lib/linear-issue-create.js');

const VERIFY = 'Fix it.\n\nVERIFY: `node --test scripts/lib/linear-drain-parked.test.mjs`';
const VAGUE = 'Bookmark icon floats off the corner. Make it line up.';

test('a session card with a safe VERIFY passes, a vague one gets the message', () => {
  assert.strictEqual(missingVerifyReason({ source: 'session', mode: 'dispatch', body: VERIFY }), null);
  const r = missingVerifyReason({ source: 'session', mode: 'dispatch', body: VAGUE });
  assert.ok(r && r.startsWith(MISSING_VERIFY_MESSAGE), r);
});

test('an unsafe command does not count as a VERIFY', () => {
  assert.ok(missingVerifyReason({ source: 'session', mode: 'dispatch', body: 'VERIFY: `rm -rf data/`' }));
});

test('exemptions: workflow filers, real-block parks, owner-judgment marker, --no-verify', () => {
  for (const source of ['digest-autofix', 'alert-router', 'workflow:Test']) {
    assert.strictEqual(missingVerifyReason({ source, mode: 'dispatch', body: VAGUE }), null, source);
  }
  assert.strictEqual(missingVerifyReason({ source: 'session', mode: 'park', parkReason: 'waiting on the owner to pick a design', body: VAGUE }), null);
  assert.strictEqual(missingVerifyReason({ source: 'session', mode: 'park', parkReason: 'needs a PostHog key for the traffic check', body: VAGUE }), null);
  assert.strictEqual(missingVerifyReason({ source: 'session', mode: 'dispatch', body: VAGUE, noVerify: 'owner-run console setting' }), null);
});

test('a takeable park reason does not exempt a vague card', () => {
  assert.ok(missingVerifyReason({ source: 'session', mode: 'park', parkReason: 'needs its own session', body: VAGUE }));
});

test('BRO-10028: a card handed to a worker with no runnable check is refused; a session\'s own card is not', () => {
  const { refusesMissingVerify } = require('../lib/linear-issue-create.js');
  // The shape that stranded 11 cards: a real check, in a form no worker may run.
  const missing = missingVerifyReason({ source: 'session', mode: 'dispatch', body: 'VERIFY: node -e "process.exit(require(\'fs\').existsSync(\'x\')?0:1)"' });
  assert.ok(missing);
  assert.equal(refusesMissingVerify({ missing, mode: 'dispatch', enforce: true }), true);
  assert.equal(refusesMissingVerify({ missing, mode: 'park', enforce: true }), true);
  assert.equal(refusesMissingVerify({ missing, mode: 'self', enforce: true }), false);
  assert.equal(refusesMissingVerify({ missing: null, mode: 'dispatch', enforce: true }), false);
  assert.equal(refusesMissingVerify({ missing, mode: 'dispatch', enforce: false }), false);
});

test('BRO-10028: createLinearIssue refuses a vague worker card before writing, and lets a session claim its own', async () => {
  const linear = require('../lib/linear-client.js');
  const { createLinearIssue } = require('../lib/linear-issue-create.js');
  const orig = linear.getTeam;
  linear.getTeam = async () => ({ id: 't', states: [{ id: 's', name: 'Todo', type: 'unstarted' }], labels: { nodes: [] } });
  const sent = [];
  const client = { createIssue: async (input) => { sent.push(input); return { identifier: 'BRO-0', id: 'i' }; } };
  const card = { title: 'zz vague card for the filing gate test', description: VAGUE, dispatch: true, source: 'session', client };
  try {
    await assert.rejects(createLinearIssue(card), (e) => e.missingVerify === true && /CREATES:/.test(e.message));
    assert.equal(sent.length, 0);
    await createLinearIssue({ ...card, claimed: true });
    assert.equal(sent.length, 1);
  } finally { linear.getTeam = orig; }
});
