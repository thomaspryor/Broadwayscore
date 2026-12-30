// BRO-10361. A card the Codex lane alarm files for "one check keeps turning back different cards"
// must not be cancelled because its notes got old. The condition is a count inside 24 hours, so it
// clears by itself when the oldest note leaves the window; the resolved-condition sweep
// (scripts/sweep-resolved-alert-cards.js) then cancelled an unstarted card with nothing fixed.
// Found by replaying the armed alarm over the real hand-back notes of Dec 25 to 30 2026.
// The same mistake ("the count dropped, so it is fixed") sat in two more places, covered below:
// the card's own VERIFY went green by ageing, and the three-card limit counted ledger conditions,
// which clear by themselves, not the cards that stay open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const H = require('../../scripts/lib/codex-lane-health.js');
const S = require('../../scripts/lib/resolved-alert-card-sweep.js');
const { alertCard, readRetainedRepeatKeys } = require('../../scripts/codex-lane-alarm.js');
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
    const live = H.liveConditionKeys({ now, prev, keyPrefix: KEY_PREFIX });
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
  assert.match(card.description, /48 hours with no Codex card turned back by this check while at least 10 Codex cards landed/);
  const src = fs.readFileSync(new URL('../../scripts/codex-lane-alarm.js', import.meta.url), 'utf8');
  assert.match(src, /note: `passes only when this check has turned back no Codex card for \$\{FLOORS\.repeatCleanWindowH\} hours/);
  // The alarm and this file's replay read the same live-key rule.
  assert.match(src, /const live = liveConditionKeys\(\{ now, prev, keyPrefix: KEY_PREFIX \}\);/);
});

const SLUG = H.checkSlug(H.checkGroup(TEARDOWN));
const at = (iso) => Date.parse(iso);

test("the card's VERIFY does not go green because the notes got old", () => {
  // 08:37 on Dec 28: the alarm cleared (two of the three cards are over a day old). Nothing was fixed.
  const cleared = at('2026-12-28T08:37:00Z');
  assert.deepEqual(H.codexLaneHealth({ nowMs: cleared, handBacks: NOTES, floors: FLOORS }).repeatOpen, [], 'the count has cleared');
  const shown = H.repeatShownClean({ nowMs: cleared, handBacks: NOTES, landedCount: 30, slug: SLUG });
  assert.equal(shown.clean, false);
  assert.match(shown.why, /most recently BRO-10051 10\.3h ago/);
  assert.equal(H.strictExitCode({ handBacksReadable: true, repeatOnly: true, repeatOpen: [], repeatCheck: SLUG, repeatClean: shown.clean }), 1, 'the VERIFY is still red');
  // The cause was fixed on Dec 29 00:33Z. 48 hours after the last card it turned back, with the runner landing cards, it is shown clean.
  const later = at('2026-12-29T22:17:00Z');
  const ok = H.repeatShownClean({ nowMs: later, handBacks: NOTES, landedCount: 28, slug: SLUG });
  assert.deepEqual(ok, { clean: true, why: 'no card turned back by it in 48h while 28 Codex cards landed' });
  assert.equal(H.strictExitCode({ handBacksReadable: true, repeatOnly: true, repeatOpen: [], repeatCheck: SLUG, repeatClean: ok.clean }), 0);
  assert.equal(H.repeatShownClean({ nowMs: later - 2 * 60_000, handBacks: NOTES, landedCount: 28, slug: SLUG }).clean, false, 'one minute short of 48 hours is not clean');
});

test('a quiet runner is not a clean check, and unreadable sources never pass', () => {
  const later = at('2026-12-30T12:00:00Z');
  const quiet = H.repeatShownClean({ nowMs: later, handBacks: NOTES, landedCount: 9, slug: SLUG });
  assert.equal(quiet.clean, false);
  assert.match(quiet.why, /only 9 Codex card\(s\) landed in the last 48h \(10 needed\)/);
  assert.equal(H.repeatShownClean({ nowMs: later, handBacks: NOTES, landedCount: 10, slug: SLUG }).clean, true);
  assert.equal(H.repeatShownClean({ nowMs: later, handBacks: NOTES, landedCount: null, slug: SLUG }).clean, false, 'landings unreadable');
  assert.equal(H.repeatShownClean({ nowMs: later, handBacks: null, landedCount: 40, slug: SLUG }).clean, false, 'notes unreadable');
  // Another test of the same file turning a card back counts against the file's card; another file does not.
  const sameFile = [{ ms: later - 3 * HOUR, card: 'BRO-1', names: ['tests/unit/tmp-git-repo-teardown-retries.test.mjs::another test'] }];
  assert.equal(H.repeatShownClean({ nowMs: later, handBacks: sameFile, landedCount: 40, slug: SLUG }).clean, false);
  const otherFile = [{ ms: later - 3 * HOUR, card: 'BRO-1', names: ['tests/unit/other.test.mjs::t'] }];
  assert.equal(H.repeatShownClean({ nowMs: later, handBacks: otherFile, landedCount: 40, slug: SLUG }).clean, true);
});

test('landed cards are counted from the runner summaries, each card once', () => {
  const nowMs = at('2026-12-30T12:00:00Z');
  const summary = (hAgo, landed, part = 'none') => ({
    createdAt: new Date(nowMs - hAgo * HOUR).toISOString(),
    body: `## Codex runner 2026-12-30: 3 card(s) worked in 100 min (slot 1)\n- Landed and Done: ${landed}\n- Landed part, back to Todo with what is left: ${part}\n- Stopped early: no`,
  });
  const summaries = [
    summary(1, 'BRO-1, BRO-2'), summary(20, 'none', 'BRO-3'), summary(30, 'BRO-3'), // BRO-3 landed part, then the rest: one card
    summary(49, 'BRO-4'), summary(-1, 'BRO-5'),                                     // outside the window, or after now
    { createdAt: new Date(nowMs - HOUR).toISOString(), body: 'a stand-down note, not a run summary\n- Landed and Done: BRO-6' },
  ];
  assert.equal(H.runnerLandedCards({ nowMs, windowH: 48, summaries }), 3);
  assert.equal(H.runnerLandedCards({ nowMs, windowH: 48, summaries: [] }), 0);
  assert.equal(H.runnerLandedCards({ nowMs, windowH: 48, summaries: null }), null, 'unreadable is not zero');
});

test('the three-card limit counts cards that are still open, not only ledger conditions', () => {
  const key = (n) => `${KEY_PREFIX}codex:${H.REPEAT_REJECTION}check-${n}`;
  const breach = (n) => ({ lane: 'codex', cls: `${H.REPEAT_REJECTION}check-${n}`, why: `3 different cards in the last 24h were turned back by the same check, check ${n}` });
  // Checks a, b, c were carded, then cleared by ageing. Their cards are still open.
  const conditions = Object.fromEntries(['a', 'b', 'c'].map((n) => [key(n), { status: 'resolved', linearIdentifier: `BRO-${n}`, resolvedAt: '2026-12-28T08:37:00.000Z' }]));
  const args = { mode: 'armed', liveKeys: new Set(), conditions, keyPrefix: KEY_PREFIX, sourceReadable: () => true };
  const retained = new Set([key('a'), key('b'), key('c')]);
  // Three new checks breach. Before: the ledger showed no open condition, so all three were filed (six cards open).
  const before = H.alertPlan({ ...args, confirmed: [breach('d'), breach('e'), breach('f')] });
  assert.equal(before.toFile.length, 3, 'without the card states the plan cannot see the open cards');
  const after = H.alertPlan({ ...args, confirmed: [breach('d'), breach('e'), breach('f')], retainedOpenKeys: retained });
  assert.deepEqual(after.toFile, []);
  assert.equal(after.deferred, 3);
  // One of the three cards was closed: one slot is free.
  const oneFree = H.alertPlan({ ...args, confirmed: [breach('d'), breach('e')], retainedOpenKeys: new Set([key('a'), key('b')]) });
  assert.deepEqual(oneFree.toFile.map((b) => b.cls), [breach('d').cls]);
  // A check whose own card is still open is routed (the router finds that card), and takes no new slot.
  const again = H.alertPlan({ ...args, confirmed: [breach('a'), breach('d')], retainedOpenKeys: retained });
  assert.deepEqual(again.toFile.map((b) => b.cls), [breach('a').cls]);
  // A key counted both ways (condition open again, card open) is one card, not two.
  const both = H.alertPlan({ ...args, conditions: { ...conditions, [key('a')]: { status: 'open', linearIdentifier: 'BRO-a' } }, confirmed: [breach('d')], retainedOpenKeys: retained });
  assert.deepEqual(both.toFile, []);
});

test('which cards are still open is read from the cards, and an unreadable card counts as open', async () => {
  const key = (n) => `${KEY_PREFIX}codex:${H.REPEAT_REJECTION}check-${n}`;
  const conditions = {
    [key('open')]: { status: 'resolved', linearIdentifier: 'BRO-1', resolvedAt: '2026-12-28T08:37:00.000Z' },
    [key('done')]: { status: 'resolved', linearIdentifier: 'BRO-2', resolvedAt: '2026-12-28T09:37:00.000Z' },
    [key('gone')]: { status: 'resolved', linearIdentifier: 'BRO-3', resolvedAt: '2026-12-28T10:37:00.000Z' },
    [key('down')]: { status: 'resolved', linearIdentifier: 'BRO-4', resolvedAt: '2026-12-28T11:37:00.000Z' },
    [key('live')]: { status: 'open', linearIdentifier: 'BRO-5' },
    [key('nocard')]: { status: 'resolved' },
    [`${KEY_PREFIX}cloud:no-run`]: { status: 'resolved', linearIdentifier: 'BRO-6' },
  };
  assert.deepEqual(H.clearedRepeatCards(conditions, KEY_PREFIX).map((c) => c.identifier), ['BRO-4', 'BRO-3', 'BRO-2', 'BRO-1'], 'cleared repeat conditions with a card, newest first');
  assert.deepEqual(H.clearedRepeatCards(conditions, KEY_PREFIX, 2).map((c) => c.identifier), ['BRO-4', 'BRO-3']);
  const asked = [];
  const origError = console.error; console.error = () => {};
  let keys;
  try {
    keys = await readRetainedRepeatKeys(conditions, { query: async (_q, { id }) => {
      asked.push(id);
      if (id === 'BRO-1') return { issue: { archivedAt: null, trashed: false, state: { type: 'unstarted' } } };
      if (id === 'BRO-2') return { issue: { archivedAt: null, trashed: false, state: { type: 'completed' } } };
      if (id === 'BRO-3') return { issue: null };
      throw new Error('Linear is down');
    } });
  } finally { console.error = origError; }
  assert.deepEqual(asked.sort(), ['BRO-1', 'BRO-2', 'BRO-3', 'BRO-4']);
  assert.deepEqual([...keys].sort(), [key('down'), key('open')].sort());
});

test('a card that stayed open is told when its check turns cards back again, once', () => {
  const b = { lane: 'codex', cls: `${H.REPEAT_REJECTION}x-12345678`, why: '3 different cards in the last 24h were turned back by the same check, tests/unit/x.test.mjs (cards D, E, F; newest 0.5h ago)' };
  const routed = { action: 'silent', linearIdentifier: 'BRO-9' };
  assert.match(H.recurrenceNote({ breach: b, wasOpen: false, routed }), /turning Codex cards back again\. Now: 3 different cards .*cards D, E, F/);
  assert.equal(H.recurrenceNote({ breach: b, wasOpen: true, routed }), null, 'already open: the cooldown path, said once already');
  assert.equal(H.recurrenceNote({ breach: b, wasOpen: false, routed: { action: 'auto', linearIdentifier: 'BRO-10' } }), null, 'a newly filed card carries the text itself');
  assert.equal(H.recurrenceNote({ breach: b, wasOpen: false, routed: { action: 'silent' } }), null);
  assert.equal(H.recurrenceNote({ breach: { lane: 'cloud', cls: 'no-run', why: 'x' }, wasOpen: false, routed }), null);
});

test('isRepeatRejectionKey reads the class out of a ledger key', () => {
  assert.equal(H.isRepeatRejectionKey('codex-lane:codex:repeat-rejection:tests-unit-x-12345678'), true);
  assert.equal(H.isRepeatRejectionKey('codex-lane:cloud:landed-none'), false);
  assert.equal(H.isRepeatRejectionKey('repeat-rejection'), false);
  assert.equal(H.isRepeatRejectionKey(null), false);
});
