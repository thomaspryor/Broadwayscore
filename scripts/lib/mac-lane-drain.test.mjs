// BRO-8997: the Mac-lane drain's pick decision. The Mac lane had no taker after the wide Mac drain
// was retired (BRO-6216): cloud pickers skip MAC-ONLY cards on purpose. These tests pin what the
// Mac's own job (linear-drain-parked.js --mac-lane) takes and what it leaves to the cloud or owner.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, '..', '..');
const { selectMacLaneCandidates, isMacLanePick } = require('./mac-lane-drain.js');

const VERIFY = '\n\nVERIFY: `node --test scripts/lib/mac-lane-drain.test.mjs`\n';
const card = (n, desc, extra = {}) => ({
  identifier: `BRO-${n}`, title: `card ${n}`, priority: 3, createdAt: `2026-09-${String(10 + (n % 15)).padStart(2, '0')}T00:00:00Z`,
  state: { type: 'unstarted', name: 'Todo' }, labels: { nodes: [] }, comments: { nodes: [] }, description: desc, ...extra,
});
const MAC = (why) => `MAC-ONLY: ${why}\n\nFix it.${VERIFY}`;

test('a Todo MAC-ONLY card naming a Mac-only thing, with a safe VERIFY, is picked', () => {
  const c = card(1, MAC('reads the Mac launchd jobs and ~/.claude state'));
  assert.equal(isMacLanePick(c), true);
  assert.deepEqual(selectMacLaneCandidates([c]).map((i) => i.identifier), ['BRO-1']);
});

test('a cloud-fit MAC-ONLY card (names nothing only the Mac has) is left for a cloud worker', () => {
  assert.equal(isMacLanePick(card(2, MAC('Needs the Mac Studio'))), false);
});

test('a plain Todo card with no MAC-ONLY line is not the Mac lane\'s', () => {
  assert.equal(isMacLanePick(card(3, `launchd cleanup.${VERIFY}`)), false);
});

test('no safe VERIFY, a started card, a NO-DISPATCH card or an awaiting-owner card is never picked', () => {
  assert.equal(isMacLanePick(card(4, 'MAC-ONLY: cmux fix\n\nno check')), false);
  assert.equal(isMacLanePick(card(5, MAC('cmux fix'), { state: { type: 'started', name: 'In Progress' } })), false);
  assert.equal(isMacLanePick(card(6, `NO-DISPATCH: owner wants to look\n${MAC('cmux fix')}`)), false);
  assert.equal(isMacLanePick(card(7, MAC('cmux fix'), { labels: { nodes: [{ name: 'awaiting-owner' }] } })), false);
});

test('order: Urgent first, then oldest; cap 1 by default; recently attempted skipped', () => {
  const low = card(8, MAC('cmux fix'), { priority: 3, createdAt: '2026-08-01T00:00:00Z' });
  const urgent = card(9, MAC('cmux fix'), { priority: 1, createdAt: '2026-11-01T00:00:00Z' });
  const older = card(10, MAC('cmux fix'), { priority: 3, createdAt: '2026-07-01T00:00:00Z' });
  assert.deepEqual(selectMacLaneCandidates([low, urgent, older]).map((i) => i.identifier), ['BRO-9']);
  assert.deepEqual(selectMacLaneCandidates([low, urgent, older], { limit: 3 }).map((i) => i.identifier), ['BRO-9', 'BRO-10', 'BRO-8']);
  assert.deepEqual(selectMacLaneCandidates([low, urgent, older], { limit: 3, alreadyAttempted: new Set(['BRO-9']) }).map((i) => i.identifier), ['BRO-10', 'BRO-8']);
});

test('a NOT-BEFORE card waits for its time', () => {
  const c = card(11, `NOT-BEFORE: 2099-01-01T00:00:00Z\n${MAC('cmux fix')}`);
  assert.deepEqual(selectMacLaneCandidates([c]), []);
});

test('the Mac runs it: a launchd job that is not retired calls the drain in --mac-lane mode', () => {
  const plist = fs.readFileSync(path.join(REPO, 'scripts/launchd/com.broadwayscore.mac-lane-drain.plist'), 'utf8');
  assert.match(plist, /<string>com\.broadwayscore\.mac-lane-drain<\/string>/);
  assert.match(plist, /node scripts\/linear-drain-parked\.js --mac-lane/);
  assert.doesNotMatch(plist, /<key>Disabled<\/key>\s*<true\/>/);
  const retired = JSON.parse(fs.readFileSync(path.join(REPO, 'config/mac-retired.json'), 'utf8'));
  const labels = JSON.stringify(retired);
  assert.ok(!labels.includes('com.broadwayscore.mac-lane-drain'), 'the Mac-lane drain must not be on the retired list');
});
