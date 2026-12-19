// BRO-8244 class guard: a rescue branch waiting for a person must NOT fail the hourly replay run.
// Failing it made check-cron-health read "no success in 13h" => "Cron stale: Replay Push Rescue" card
// (BRO-6859, BRO-7493, BRO-8063). Waiting is reported through the notify step instead.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const { waitingForPerson } = createRequire(import.meta.url)('../../scripts/lib/push-rescue.js');
const src = fs.readFileSync(new URL('../../scripts/lib/push-rescue.js', import.meta.url), 'utf8');
const wf = fs.readFileSync(new URL('../../.github/workflows/replay-push-rescue.yml', import.meta.url), 'utf8');

test('waitingForPerson picks only keepForHuman branches', () => {
  const m = { refs: [{ ref: 'a', keepForHuman: true }, { ref: 'b', keepForHuman: false }, { ref: 'c' }] };
  assert.deepEqual(waitingForPerson(m).map((r) => r.ref), ['a']);
  assert.deepEqual(waitingForPerson({}), []);
});

test('cliPrune never sets a failing exit code for waiting branches', () => {
  const prune = src.slice(src.indexOf('function cliPrune'), src.indexOf('function waitingForPerson'));
  assert.ok(prune.includes('waitingForPerson(manifest)'));
  assert.ok(!/process\.exitCode\s*=\s*1/.test(prune), 'cliPrune must not fail the run for a branch waiting on a person');
});

test('workflow reports waiting branches through a dispatched Linear card, not notify-failure', () => {
  assert.match(wf, /id: prune/);
  assert.match(wf, /steps\.prune\.outputs\.waiting/);
  const step = wf.slice(wf.indexOf('Report branches waiting for a pick'));
  const body = step.split('- name:')[0];
  assert.match(body, /linear-brain\.js create/);
  assert.match(body, /LINEAR_API_KEY/);
  assert.doesNotMatch(body, /uses:.*notify-failure/, 'notify-failure only delivers for severity=critical; a warning there is silent');
});

test('the waiting-card step is a dispatched worker card with the rule decided, never an owner ask (BRO-8930)', () => {
  const req = createRequire(import.meta.url);
  const { createLimboReason } = req('../../scripts/lib/owner-judgment-limbo-guard.js');
  const { gateText } = req('../../scripts/lib/owner-escalation-gate.js');
  const step = wf.slice(wf.indexOf('Report branches waiting for a pick')).split('- name:')[0];
  assert.match(step, /--dispatch/);
  assert.doesNotMatch(step, /--park|PARK_REASON/);
  const notes = /CARD_NOTES: \|\n((?:\s{12}.*\n?|\n)+)/.exec(step)[1].replace(/^ {12}/gm, '');
  assert.doesNotMatch(notes, /DECISION NEEDED/);
  assert.match(notes, /fuller copy wins; on a tie keep main/);
  assert.equal(createLimboReason({ body: notes, parkReason: '' }), null);
  assert.equal(gateText(notes, { env: { OWNER_ESCALATION_ENFORCE: '1' }, log: () => {} }).verdict, null);
});
