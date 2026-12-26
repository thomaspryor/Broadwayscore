import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const H = require('./dead-end-card-handler.js');
const D = require('./linear-drain-parked.js');
const M = require('./mac-only-marker.js');

// BRO-9993: an auto-filed parked card handed to the Mac must be one the Mac drain takes.
const FILED = `PARKED: ${D.AUTO_FILED_MARKER} (kind: stuck thing)\n\n## Problem\n\nStuck.\n\nVERIFY: node --test scripts/lib/x.test.mjs\n`;
const card = (description, title = 'Stuck thing needs a look') => ({ identifier: 'BRO-1', title, priority: 3, state: { type: 'unstarted', name: 'Todo' }, description, comments: { nodes: [] }, labels: { nodes: [] } });
const REPORT = 'Status: paused\n\nNeeds the Mac: the watchdog launchd job only exists on the Mac.';

test('handler hand-off makes an auto-filed parked card drainable', () => {
  assert.equal(D.isMacOnlyDrainable(card(FILED)), false);
  assert.equal(H.classifyBlocker(REPORT), 'mac');
  const out = card(H.parkedDescription(FILED, 'mac', null, 'launchd'));
  assert.equal(D.isMacOnlyDrainable(out), true);
  assert.equal(M.macLaneVerdict(out).verdict, 'mac-queue');
  assert.equal(D.macOnlyRefusalReason(out), null);
  assert.ok(out.description.includes(D.AUTO_FILED_MARKER), 'dedup marker survives');
});

test("a person's PARKED line is left alone and reported", () => {
  const out = card(H.parkedDescription(`${FILED}\nPARKED: hold for the owner\n`, 'mac', null, 'launchd'));
  assert.match(out.description, /^PARKED: hold for the owner$/m);
  assert.match(D.macOnlyRefusalReason(out), /PARKED_SENTINEL/);
});

test('a bare "needs the Mac" is not sent to the Mac lane', () => {
  assert.equal(H.classifyBlocker('Status: paused\n\nThis needs the Mac.'), null);
});

test('an autofix-titled Mac card carries the autofix waiver', () => {
  const issue = card('MAC-ONLY: launchd\n\nVERIFY: node --test scripts/lib/x.test.mjs', 'BSC Daily: stuck thing');
  assert.equal(D.drainDispatchOpts(issue).allowAutofixFiled, true);
});

const ago = (d) => new Date(Date.parse('2026-12-27T00:00:00Z') - d * 86400000).toISOString();
const pause = (text, d) => ({ body: `**Session report (paused)** ${text}`, createdAt: ago(d) });
const decide = (comments) => H.decidePaused({ issue: { ...card(FILED), comments }, comments, nowMs: Date.parse('2026-12-27T00:00:00Z') });

// Built from decidePaused's own output, so a dropped macTerm fails here.
test('decidePaused passes the term that makes the hand-off drainable', () => {
  const d = decide([pause('a', 70), pause('b', 60), pause('Needs the Mac: the launchd job is there.', 50)]);
  assert.equal(d.kind, 'mac');
  const out = card(H.parkedDescription(FILED, d.kind, d.block, d.macTerm));
  assert.equal(M.macLaneVerdict(out).verdict, 'mac-queue');
  assert.equal(D.macOnlyRefusalReason(out), null);
});

test('an escaped Linear term still counts', () => {
  assert.equal(H.classifyBlocker('Needs the Mac: it is mac\\-local state.'), 'mac');
});

test('after a re-scope, only a named Mac-only thing goes to the Mac', () => {
  const after = (text) => decide([pause('a', 70), pause('b', 60), pause('c', 50), { body: H.buildRescopeComment({ pauses: 3, lastPauseBody: 'c' }), createdAt: ago(40) }, pause(text, 30)]);
  assert.equal(after('Needs the Mac: the launchd job is there.').kind, 'mac');
  assert.equal(after('One step needs the Mac.').kind, 'no-progress');
});
