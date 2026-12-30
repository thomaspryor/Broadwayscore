// BRO-10361. A card the Codex lane alarm files for "one check keeps turning back different cards"
// must not be cancelled because its notes got old. The condition is a count inside 24 hours, so it
// clears by itself when the oldest note leaves the window; the resolved-condition sweep
// (scripts/sweep-resolved-alert-cards.js) then cancelled an unstarted card with nothing fixed.
// Found by replaying the armed alarm over the real hand-back notes of Dec 25 to 30 2026.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const H = require('../../scripts/lib/codex-lane-health.js');
const S = require('../../scripts/lib/resolved-alert-card-sweep.js');
const { alertCard } = require('../../scripts/codex-lane-alarm.js');
const { buildCardNotes } = require('../../scripts/lib/owner-alert-router.js');
const { DISPATCH_AT_FILING_MARKER } = require('../../scripts/lib/linear-drain-parked.js');

const HOUR = 3600_000;
const KEY_PREFIX = 'codex-lane:';
const TEARDOWN = 'tests/unit/tmp-git-repo-teardown-retries.test.mjs::a temp repo is removed with retries';
// The real times that check turned cards back (Linear hand-back notes, Dec 2026).
const NOTES = [
  ['2026-12-25T11:45:00Z', 'BRO-9890'], ['2026-12-26T19:37:00Z', 'BRO-9889'], ['2026-12-27T08:26:00Z', 'BRO-10001'],
  ['2026-12-27T14:20:00Z', 'BRO-10039'], ['2026-12-27T22:16:00Z', 'BRO-10051'],
].map(([at, card]) => ({ ms: Date.parse(at), card, names: [TEARDOWN] }));
const FLOORS = { ...H.FLOORS, repeatRejectLiveFromMs: Date.parse('2026-12-20T00:00:00Z') };

/** The card body the router files for a breach, the way dispatchCard builds it for a dispatch-at-filing caller. */
function filedBody(b, key) {
  const notes = buildCardNotes({ ...alertCard(b), conditionKey: key, verify: { line: 'VERIFY: node --test x.test.mjs', note: 'n' } });
  return `${DISPATCH_AT_FILING_MARKER} (BRO-4054; condition: ${key}). The Mac-side red-first pass dispatches it headless within ~5 minutes of filing.\n\n${notes}`;
}
const untouched = (description) => ({ state: { type: 'unstarted' }, description, comments: { nodes: [] } });

/** Hour by hour, as the scheduled job does: file what the plan says, clear what it says. -> events */
function replay(fromIso, toIso) {
  const conditions = {};
  const events = [];
  for (let nowMs = Date.parse(fromIso); nowMs <= Date.parse(toIso); nowMs += HOUR) {
    const { now, prev, confirmed } = H.confirmedBreaches({ nowMs, handBacks: NOTES, floors: FLOORS });
    const live = new Set([...now.breaches, ...prev.flatMap((p) => p.breaches)].map((b) => `${KEY_PREFIX}${b.lane}:${b.cls}`));
    for (const slug of now.repeatOpen) live.add(`${KEY_PREFIX}codex:${H.REPEAT_REJECTION}${slug}`);
    const plan = H.alertPlan({ mode: 'armed', confirmed: confirmed.filter(H.isRepeatRejection), liveKeys: live, conditions, keyPrefix: KEY_PREFIX, sourceReadable: () => true });
    for (const key of plan.toResolve) { conditions[key].status = 'resolved'; events.push({ at: nowMs, what: 'clear', key }); }
    for (const b of plan.toFile) {
      const key = `${KEY_PREFIX}${b.lane}:${b.cls}`;
      if (conditions[key] && conditions[key].status === 'open') continue;
      conditions[key] = { status: 'open' };
      events.push({ at: nowMs, what: 'file', key, body: filedBody(b, key) });
    }
  }
  return events;
}

test('replay of the real teardown case: the condition clears twice with nothing fixed, and the card is not cancelled', () => {
  const events = replay('2026-12-27T12:37:00Z', '2026-12-28T12:37:00Z');
  const key = `${KEY_PREFIX}codex:${H.REPEAT_REJECTION}${H.checkSlug(H.checkGroup(TEARDOWN))}`;
  assert.ok(H.isRepeatRejectionKey(key));
  // The ledger condition clears whenever the oldest of the three notes is a day old, and a later
  // card files it again. That is ageing, not a fix: the cause was fixed on Dec 29.
  assert.deepEqual(events.map((e) => `${new Date(e.at).toISOString().slice(5, 16)} ${e.what} ${e.key === key ? 'teardown' : e.key}`), [
    '12-27T15:37 file teardown', '12-27T21:37 clear teardown', '12-27T23:37 file teardown', '12-28T08:37 clear teardown',
  ]);
  // What this card is about: the sweep must leave the untouched card alone each time it clears.
  for (const filed of events.filter((e) => e.what === 'file')) assert.equal(S.skipReason(untouched(filed.body), key), 'clears-by-ageing');
});

test('every other auto-filed card is still cancelled when its condition clears', () => {
  // The lane-wide classes of the same alarm clear on observed health, so they keep the cancel.
  const lane = { lane: 'cloud', cls: 'no-run', why: 'no cloud run finished in 9h' };
  const laneKey = `${KEY_PREFIX}cloud:no-run`;
  assert.equal(S.clearsByAgeing(laneKey), false);
  assert.equal(S.skipReason(untouched(filedBody(lane, laneKey)), laneKey), null);
  // The router's parked filing line for an unrelated condition.
  assert.equal(S.clearsByAgeing('gap:a'), false);
  assert.equal(S.skipReason(untouched(`${S.AUTO_FILED_LINE}gap:a); parked for triage.`), 'gap:a'), null);
  assert.equal(S.clearsByAgeing(''), false);
  assert.equal(S.clearsByAgeing(undefined), false);
});

test('the earlier skip reasons keep their names for a repeat-rejection card', () => {
  const key = `${KEY_PREFIX}codex:${H.REPEAT_REJECTION}${H.checkSlug('tests/unit/x.test.mjs')}`;
  const b = { lane: 'codex', cls: `${H.REPEAT_REJECTION}${H.checkSlug('tests/unit/x.test.mjs')}`, why: '3 different cards in the last 24h were turned back by the same check, tests/unit/x.test.mjs (cards A, B, C; newest 0.5h ago)' };
  const body = filedBody(b, key);
  assert.equal(S.skipReason(null, key), 'issue-not-found');
  assert.equal(S.skipReason({ ...untouched(body), state: { type: 'started' } }, key), 'state-started');
  assert.equal(S.skipReason({ ...untouched(body), state: { type: 'completed' } }, key), 'state-completed');
  assert.equal(S.skipReason(untouched('A design card that mentions the key in passing'), key), 'not-filed-for-this-condition');
  // Linear stores punctuation backslash-escaped; the rule reads the key, not the card text.
  assert.equal(S.skipReason(untouched(body.replace(/-/g, '\\-').replace(/:/g, '\\:')), key), 'not-filed-for-this-condition');
  assert.equal(S.skipReason(untouched(body), key), 'clears-by-ageing');
  // A card someone commented on was never cancelled; it still is not.
  assert.equal(S.skipReason({ ...untouched(body), comments: { nodes: [{ body: 'looking' }] } }, key), 'clears-by-ageing');
});

test('the card tells its worker that clearing is not a fix', () => {
  const b = { lane: 'codex', cls: `${H.REPEAT_REJECTION}x-12345678`, why: '3 different cards in the last 24h were turned back by the same check, tests/unit/x.test.mjs (cards A, B, C; newest 0.5h ago)' };
  const card = alertCard(b);
  assert.match(card.description, /not cancelled when the alarm clears/);
  assert.match(card.description, /close on the landed fix/);
  const lane = alertCard({ lane: 'cloud', cls: 'no-run', why: 'x' });
  assert.doesNotMatch(lane.description, /not cancelled when the alarm clears/);
  const src = fs.readFileSync(new URL('../../scripts/codex-lane-alarm.js', import.meta.url), 'utf8');
  assert.match(src, /note: 'passes when this check is no longer at three different cards inside 24 hours; that also happens by itself/);
});

test('isRepeatRejectionKey reads the class out of a ledger key', () => {
  assert.equal(H.isRepeatRejectionKey('codex-lane:codex:repeat-rejection:tests-unit-x-12345678'), true);
  assert.equal(H.isRepeatRejectionKey('codex-lane:cloud:landed-none'), false);
  assert.equal(H.isRepeatRejectionKey('repeat-rejection'), false);
  assert.equal(H.isRepeatRejectionKey(null), false);
});
