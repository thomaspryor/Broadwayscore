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
const ALARM = require('../../scripts/codex-lane-alarm.js');
const { alertCard, readRetainedRepeatCards, runAlerts } = ALARM;
const ALARM_SRC = fs.readFileSync(new URL('../../scripts/codex-lane-alarm.js', import.meta.url), 'utf8');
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

test('which cards are still open is read from the cards: unreadable counts as open, deleted as gone', async () => {
  const key = (n) => `${KEY_PREFIX}codex:${H.REPEAT_REJECTION}check-${n}`;
  const nowMs = at('2026-12-29T12:00:00Z');
  const conditions = {
    [key('open')]: { status: 'resolved', linearIdentifier: 'BRO-1', resolvedAt: '2026-12-28T08:37:00.000Z' },
    [key('done')]: { status: 'resolved', linearIdentifier: 'BRO-2', resolvedAt: '2026-12-28T09:37:00.000Z' },
    [key('gone')]: { status: 'resolved', linearIdentifier: 'BRO-3', resolvedAt: '2026-12-28T10:37:00.000Z' },
    [key('down')]: { status: 'resolved', linearIdentifier: 'BRO-4', resolvedAt: '2026-12-28T11:37:00.000Z' },
    [key('old')]: { status: 'resolved', linearIdentifier: 'BRO-7', resolvedAt: '2026-12-20T11:37:00.000Z' },
    [key('live')]: { status: 'open', linearIdentifier: 'BRO-5' },
    [key('nocard')]: { status: 'resolved', resolvedAt: '2026-12-28T11:37:00.000Z' },
    [`${KEY_PREFIX}cloud:no-run`]: { status: 'resolved', linearIdentifier: 'BRO-6', resolvedAt: '2026-12-28T11:37:00.000Z' },
  };
  const ids = (opts) => H.clearedRepeatCards(conditions, KEY_PREFIX, { nowMs, ...opts }).map((c) => c.identifier);
  assert.deepEqual(ids(), ['BRO-4', 'BRO-3', 'BRO-2', 'BRO-1'], 'cleared repeat conditions with a card, inside the three days a card holds its place, newest first');
  // A card whose alarm cleared nine days ago no longer holds a place, unless its own check is breaching now.
  assert.deepEqual(ids({ alsoKeys: new Set([key('old')]) }), ['BRO-7', 'BRO-4', 'BRO-3', 'BRO-2', 'BRO-1']);
  assert.deepEqual(ids({ alsoKeys: new Set([key('old')]), max: 2 }), ['BRO-7', 'BRO-4'], 'the breaching check is never the one cut');
  assert.deepEqual(ids({ holdH: 26 }), ['BRO-4', 'BRO-3']);
  const asked = [];
  const origError = console.error; console.error = () => {};
  let cards;
  try {
    cards = await readRetainedRepeatCards(conditions, { nowMs, query: async (_q, { id }) => {
      asked.push(id);
      if (id === 'BRO-1') return { issue: { archivedAt: null, trashed: false, state: { type: 'unstarted' } } };
      if (id === 'BRO-2') return { issue: { archivedAt: null, trashed: false, state: { type: 'completed' } } };
      // What Linear really answers for a deleted id (linear-client.js isIssueMissingOnRead).
      if (id === 'BRO-3') throw Object.assign(new Error('Linear GraphQL error'), { linearErrors: [{ message: 'Entity not found: Issue - Could not find referenced Issue.' }] });
      throw new Error('Linear is down');
    } });
  } finally { console.error = origError; }
  assert.deepEqual(asked.sort(), ['BRO-1', 'BRO-2', 'BRO-3', 'BRO-4']);
  assert.deepEqual([...cards].sort(), [[key('down'), 'BRO-4'], [key('open'), 'BRO-1']].sort());
});

test('recurrenceNote is the current failure text, for a repeat rejection only', () => {
  const b = { lane: 'codex', cls: `${H.REPEAT_REJECTION}x-12345678`, why: '3 different cards in the last 24h were turned back by the same check, tests/unit/x.test.mjs (cards D, E, F; newest 0.5h ago)' };
  assert.match(H.recurrenceNote(b), /turning Codex cards back again\. Now: 3 different cards .*cards D, E, F/);
  assert.equal(H.recurrenceNote({ lane: 'cloud', cls: 'no-run', why: 'x' }), null);
  assert.equal(H.recurrenceNote(null), null);
});

// The alarm's real card sequence (runAlerts) with the router and Linear stubbed.
function harness({ conditions = {}, cardStates = {}, commentFails = false } = {}) {
  const calls = { routed: [], filed: [], resolved: [], comments: [], log: [] };
  const deps = {
    log: (line) => calls.log.push(line),
    router: {
      loadLedger: () => ({ conditions }),
      resolveCondition: (key) => { calls.resolved.push(key); conditions[key].status = 'resolved'; },
      // The router: a condition still open is inside its cooldown (silent, whatever its card's state);
      // a cleared one reuses its open card when there is one (silent), else a card is filed.
      routeAlert: async (a) => {
        calls.routed.push(a);
        const existing = conditions[a.conditionKey];
        if (existing && existing.status === 'open') return { action: 'silent', linearIdentifier: existing.linearIdentifier };
        const reuse = existing && existing.linearIdentifier && cardStates[existing.linearIdentifier] === 'unstarted';
        if (!reuse) calls.filed.push(a.conditionKey);
        conditions[a.conditionKey] = { status: 'open', linearIdentifier: reuse ? existing.linearIdentifier : `BRO-new-${calls.routed.length}` };
        return { action: reuse ? 'silent' : 'auto', linearIdentifier: conditions[a.conditionKey].linearIdentifier };
      },
    },
    query: async (_q, { id }) => ({ issue: { archivedAt: null, trashed: false, state: { type: cardStates[id] || 'completed' } } }),
    createComment: async (id, body) => { if (commentFails) throw new Error('Linear is down'); calls.comments.push({ id, body }); },
  };
  return { calls, deps, conditions };
}
const repeatKey = (n) => `${KEY_PREFIX}codex:${H.REPEAT_REJECTION}check-${n}`;
const repeatBreach = (n) => ({ lane: 'codex', cls: `${H.REPEAT_REJECTION}check-${n}`, why: `3 different cards in the last 24h were turned back by the same check, check ${n} (cards A, B, C; newest 0.5h ago)` });
const healthWith = (breaches) => ({ breaches, unknown: [], repeatOpen: breaches.map((b) => b.cls.slice(H.REPEAT_REJECTION.length)) });
const NOW = at('2026-12-29T12:00:00Z');
const clearedCard = (id, when = '2026-12-28T12:00:00.000Z') => ({ status: 'resolved', linearIdentifier: id, resolvedAt: when });

test('runAlerts: three open cards hold the limit, and the check left without a card is said loudly', async () => {
  const h = harness({
    conditions: { [repeatKey('a')]: clearedCard('BRO-a'), [repeatKey('b')]: clearedCard('BRO-b'), [repeatKey('c')]: clearedCard('BRO-c') },
    cardStates: { 'BRO-a': 'unstarted', 'BRO-b': 'started', 'BRO-c': 'unstarted' },
  });
  const d = repeatBreach('d');
  const now = healthWith([d]);
  const r = await runAlerts({ mode: 'armed', now, prev: [now], confirmed: [d], handBacks: [], nowMs: NOW, env: {}, deps: h.deps });
  assert.equal(h.calls.routed.length, 0, 'no fourth card');
  assert.equal(r.dispatchFailed, false);
  const warning = h.calls.log.find((l) => l.startsWith('::warning::'));
  assert.match(warning, /1 check\(s\) confirmed turning back Codex cards got no card \(check-d\): 3 such cards are already open \(BRO-a, BRO-b, BRO-c\)/);
  // One of the three is closed: the place is free and the card is filed.
  const h2 = harness({
    conditions: { [repeatKey('a')]: clearedCard('BRO-a'), [repeatKey('b')]: clearedCard('BRO-b'), [repeatKey('c')]: clearedCard('BRO-c') },
    cardStates: { 'BRO-a': 'unstarted', 'BRO-b': 'completed', 'BRO-c': 'unstarted' },
  });
  await runAlerts({ mode: 'armed', now, prev: [now], confirmed: [d], handBacks: [], nowMs: NOW, env: {}, deps: h2.deps });
  assert.deepEqual(h2.calls.routed.map((a) => a.conditionKey), [repeatKey('d')]);
  assert.match(h2.calls.routed[0].verify.line, /^VERIFY: node --test --test-name-pattern=check-d tests\/live\/codex-repeat-rejection-clean\.test\.mjs$/);
  assert.match(h2.calls.routed[0].verify.note, /passes only when this check has turned back no Codex card for 48 hours while at least 10 Codex cards landed/);
  // Three cards whose alarms cleared more than three days ago no longer hold the limit.
  const old = '2026-12-25T12:00:00.000Z';
  const h3 = harness({
    conditions: { [repeatKey('a')]: clearedCard('BRO-a', old), [repeatKey('b')]: clearedCard('BRO-b', old), [repeatKey('c')]: clearedCard('BRO-c', old) },
    cardStates: { 'BRO-a': 'unstarted', 'BRO-b': 'unstarted', 'BRO-c': 'unstarted' },
  });
  await runAlerts({ mode: 'armed', now, prev: [now], confirmed: [d], handBacks: [], nowMs: NOW, env: {}, deps: h3.deps });
  assert.deepEqual(h3.calls.routed.map((a) => a.conditionKey), [repeatKey('d')], 'forgotten cards do not silence the alarm for good');
});

test('runAlerts: a card that stayed open is told once when its check turns cards back again', async () => {
  const h = harness({ conditions: { [repeatKey('a')]: clearedCard('BRO-a', '2026-12-20T12:00:00.000Z') }, cardStates: { 'BRO-a': 'unstarted' } });
  const a = repeatBreach('a');
  const now = healthWith([a]);
  const run = () => runAlerts({ mode: 'armed', now, prev: [now], confirmed: [a], handBacks: [], nowMs: NOW, env: {}, deps: h.deps });
  await run();
  assert.deepEqual(h.calls.comments.map((c) => c.id), ['BRO-a'], 'its own card is found however long ago the alarm cleared');
  assert.match(h.calls.comments[0].body, /Now: 3 different cards .* check a /);
  assert.deepEqual(h.calls.routed.map((x) => x.conditionKey), [repeatKey('a')], 'then routed, which re-opens the ledger condition on the same card');
  assert.equal(h.conditions[repeatKey('a')].linearIdentifier, 'BRO-a');
  await run();
  assert.equal(h.calls.comments.length, 1, 'the next run does not say it again');
  // A new card (nothing open for the check) carries the text itself: no comment.
  const fresh = harness();
  await runAlerts({ mode: 'armed', now, prev: [now], confirmed: [a], handBacks: [], nowMs: NOW, env: {}, deps: fresh.deps });
  assert.equal(fresh.calls.comments.length, 0);
  assert.equal(fresh.calls.routed.length, 1);
});

test('runAlerts: a comment that fails is tried again on the next run and fails the job, without claiming a card is missing', async () => {
  const h = harness({ conditions: { [repeatKey('a')]: clearedCard('BRO-a') }, cardStates: { 'BRO-a': 'unstarted' }, commentFails: true });
  const a = repeatBreach('a');
  const now = healthWith([a]);
  const r = await runAlerts({ mode: 'armed', now, prev: [now], confirmed: [a], handBacks: [], nowMs: NOW, env: {}, deps: h.deps });
  assert.equal(h.calls.routed.length, 0, 'not routed, so the ledger condition stays cleared and the next run tries again');
  assert.equal(h.conditions[repeatKey('a')].status, 'resolved');
  assert.deepEqual([r.dispatchFailed, r.noteFailed], [false, true], 'the job goes red (exit 3) on noteFailed, so a comment that keeps failing is seen');
  assert.ok(h.calls.log.some((l) => /^::error::.*could not tell BRO-a/.test(l)));
  assert.match(ALARM_SRC, /if \(dispatchFailed \|\| noteFailed\) return 3;/);
});

test('runAlerts: a card that could not be filed is reported (the job exits 3), and the run link reaches the router', async () => {
  const a = repeatBreach('a');
  const now = healthWith([a]);
  const run = (routeAlert, env = {}) => {
    const h = harness();
    h.deps.router.routeAlert = async (x) => { h.calls.routed.push(x); return routeAlert(x); };
    return runAlerts({ mode: 'armed', now, prev: [now], confirmed: [a], handBacks: [], nowMs: NOW, env, deps: h.deps }).then((r) => ({ r, h }));
  };
  assert.equal((await run(async () => ({ action: 'auto', linearIdentifier: 'BRO-1' }))).r.dispatchFailed, false);
  assert.equal((await run(async () => ({ action: 'auto', linearIdentifier: 'BRO-1', dispatchOk: false }))).r.dispatchFailed, true, 'filed but not started');
  assert.equal((await run(async () => ({ action: 'auto' }))).r.dispatchFailed, true, 'no card came back');
  assert.equal((await run(async () => ({ action: 'silent' }))).r.dispatchFailed, true, 'silent with no card is a breach nobody tracks');
  assert.equal((await run(async () => { throw new Error('router down'); })).r.dispatchFailed, true, 'the router threw');
  const withRun = await run(async () => ({ action: 'auto', linearIdentifier: 'BRO-1' }), { GITHUB_RUN_ID: '77', GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r' });
  assert.deepEqual(withRun.h.calls.routed[0].dispatchAtFiling, { runId: '77', runUrl: 'https://github.com/o/r/actions/runs/77' });
  assert.equal((await run(async () => ({ action: 'auto', linearIdentifier: 'BRO-1' }))).h.calls.routed[0].dispatchAtFiling, undefined);
});

test('runAlerts: a card closed on its landed fix holds no place while its count is still ageing out', async () => {
  // a, b and c were carded, fixed and closed; their counts stay at three for hours, so the ledger conditions are still open.
  const open = (id) => ({ status: 'open', linearIdentifier: id });
  const d = repeatBreach('d');
  const [a, b, c] = ['a', 'b', 'c'].map(repeatBreach);
  const now = healthWith([a, b, c, d]);
  const closed = harness({ conditions: { [repeatKey('a')]: open('BRO-a'), [repeatKey('b')]: open('BRO-b'), [repeatKey('c')]: open('BRO-c') }, cardStates: { 'BRO-a': 'completed', 'BRO-b': 'canceled', 'BRO-c': 'completed' } });
  const r = await runAlerts({ mode: 'armed', now, prev: [now], confirmed: [a, b, c, d], handBacks: [], nowMs: NOW, env: {}, deps: closed.deps });
  assert.equal(r.plan.deferred, 0);
  assert.deepEqual(closed.calls.filed, [repeatKey('d')], 'the fourth check gets its card, and the three fixed checks get no second one');
  assert.equal(closed.calls.comments.length, 0);
  // The same with the three cards still open: the limit holds, and the warning names open cards only.
  const still = harness({ conditions: { [repeatKey('a')]: open('BRO-a'), [repeatKey('b')]: open('BRO-b'), [repeatKey('c')]: open('BRO-c') }, cardStates: { 'BRO-a': 'unstarted', 'BRO-b': 'started', 'BRO-c': 'unstarted' } });
  const r2 = await runAlerts({ mode: 'armed', now, prev: [now], confirmed: [a, b, c, d], handBacks: [], nowMs: NOW, env: {}, deps: still.deps });
  assert.equal(r2.plan.deferred, 1);
  assert.ok(!still.calls.routed.some((x) => x.conditionKey === repeatKey('d')));
  // Two open, one closed: one place is free, and a second new check is left out with a warning that does not name the closed card.
  const e = repeatBreach('e');
  const now2 = healthWith([a, b, c, d, e]);
  const mixed = harness({ conditions: { [repeatKey('a')]: open('BRO-a'), [repeatKey('b')]: open('BRO-b'), [repeatKey('c')]: open('BRO-c') }, cardStates: { 'BRO-a': 'unstarted', 'BRO-b': 'completed', 'BRO-c': 'unstarted' } });
  const r3 = await runAlerts({ mode: 'armed', now: now2, prev: [now2], confirmed: [a, b, c, d, e], handBacks: [], nowMs: NOW, env: {}, deps: mixed.deps });
  assert.equal(r3.plan.deferred, 1);
  const warning = mixed.calls.log.find((l) => /got no card/.test(l));
  assert.ok(warning.includes('BRO-a') && warning.includes('BRO-c') && !warning.includes('BRO-b'), warning);
});

test('a check breaching now always finds its open card, however many breach together; a full read of notes is not taken as complete', async () => {
  const conditions = {};
  for (let i = 0; i < 30; i++) conditions[repeatKey(`n${i}`)] = clearedCard(`BRO-n${i}`, '2026-12-01T00:00:00.000Z');
  const alsoKeys = new Set(Object.keys(conditions));
  assert.equal(H.clearedRepeatCards(conditions, KEY_PREFIX, { nowMs: NOW, alsoKeys, max: 20 }).length, 30, 'breaching keys are never cut by max');
  assert.equal(H.clearedRepeatCards(conditions, KEY_PREFIX, { nowMs: NOW, max: 20 }).length, 0, 'cleared long ago and not breaching: not read');
  assert.deepEqual(H.openRepeatCards({ [repeatKey('a')]: { status: 'open', linearIdentifier: 'BRO-a' }, [repeatKey('b')]: { status: 'open' }, [repeatKey('c')]: clearedCard('BRO-c'), [`${KEY_PREFIX}codex:no-landings`]: { status: 'open', linearIdentifier: 'BRO-x' } }, KEY_PREFIX), [{ key: repeatKey('a'), identifier: 'BRO-a' }]);
  // readHandBacks stops at HAND_BACK_MAX notes; at the limit the 48-hour window may be missing its oldest notes.
  const note = (i) => ({ createdAt: new Date(NOW - i * 1000).toISOString(), issue: { identifier: `BRO-${i}` }, body: 'x' });
  const full = await ALARM.readHandBacks({ nowMs: NOW, list: async () => Array.from({ length: ALARM.HAND_BACK_MAX }, (_, i) => note(i)) });
  const some = await ALARM.readHandBacks({ nowMs: NOW, list: async () => [note(1), note(2)] });
  assert.deepEqual([full.incomplete, some.incomplete, some.length], [true, false, 2]);
  assert.match(ALARM_SRC, /handBacks && handBacks\.incomplete \? \{ clean: false, why:/);
});

test('runAlerts: a report-only run files nothing and warns; a cleared condition is resolved', async () => {
  const a = repeatBreach('a');
  const h = harness();
  const r = await runAlerts({ mode: 'shadow', now: healthWith([a]), prev: [], confirmed: [a], handBacks: [], nowMs: NOW, env: {}, deps: h.deps });
  assert.deepEqual([h.calls.routed.length, r.plan, r.dispatchFailed, r.noteFailed], [0, null, false, false]);
  assert.ok(h.calls.log[0].includes('report-only run'));
  const h2 = harness({ conditions: { [repeatKey('a')]: { status: 'open', linearIdentifier: 'BRO-a' } }, cardStates: { 'BRO-a': 'unstarted' } });
  const quiet = healthWith([]);
  await runAlerts({ mode: 'armed', now: quiet, prev: [quiet], confirmed: [], handBacks: [], nowMs: NOW, env: {}, deps: h2.deps });
  assert.deepEqual(h2.calls.resolved, [repeatKey('a')]);
  // Notes nobody could read never clear a repeat condition.
  const h3 = harness({ conditions: { [repeatKey('a')]: { status: 'open', linearIdentifier: 'BRO-a' } }, cardStates: { 'BRO-a': 'unstarted' } });
  await runAlerts({ mode: 'armed', now: quiet, prev: [quiet], confirmed: [], handBacks: null, nowMs: NOW, env: {}, deps: h3.deps });
  assert.deepEqual(h3.calls.resolved, []);
});
