// BRO-8498: the two board dead ends (paused-repeatedly cards, finished-looking cards with no runnable check)
// each get a handler. These tests require() the real functions (CLAUDE.md rule 15); with the handler
// reverted (or the board row's handler list emptied) they fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const H = require('../lib/dead-end-card-handler.js');
const pick = require('../lib/cloud-worker-pick.js');
const hd = require('../lib/headless-dispatchability.js');
const { categorizeBoard, CATEGORIES } = require('../lib/board-categories.js');
const { HANDLERS, KNOWN_GAPS } = require('../lib/board-handlers.js');

const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const NOW = Date.parse('2026-11-29T12:00:00Z');
const daysAgo = (d) => new Date(NOW - d * 86400000).toISOString();
const pause = (body, d) => ({ body: `**Session report (paused)** ${body}`, createdAt: daysAgo(d) });

function card(over = {}) {
  return {
    id: 'id-1', identifier: 'BRO-9001', title: 'A paused card', priority: 3, description: 'Do the thing.',
    updatedAt: daysAgo(10), createdAt: daysAgo(60), state: { name: 'Paused', type: 'backlog' },
    comments: [pause('Ran out of time on step two.', 30), pause('Still blocked on step two.', 20), pause('Step two again.', 12)],
    ...over,
  };
}

test('fixture: the picker really skips this card as paused-repeatedly (the premise of the handler)', () => {
  const c = card();
  assert.equal(pick.pausedHistorySkipReason(c.comments, NOW, { priority: c.priority, pausedBacklog: true }), 'paused-repeatedly');
});

test('decidePaused: an unclassified blocker is re-scoped once', () => {
  const c = card();
  const d = H.decidePaused({ issue: c, comments: c.comments, nowMs: NOW });
  assert.equal(d.action, 'rescope');
  assert.equal(d.pauses, 3);
});

test('decidePaused: a named blocker parks with the matching kind (a fresh DECISION NEEDED is the picker\'s awaiting-owner state, not this one)', () => {
  const cases = [
    ['DECISION NEEDED: approve the paid spend for the next WE tranche?', 'decision'],
    // BRO-8925: Mac work is its own kind (MAC-ONLY line, the Mac lane), not an owner block.
    ['The scraper keys absent in the cloud lane, needs the Mac.', 'mac'],
    ['The cloud session has no scraper credentials for this source.', 'cloud-cannot'],
    ['Needs a bulk paid scrape of hundreds of dollars.', 'paid-spend'],
  ];
  for (const [text, kind] of cases) {
    const c = card({ comments: [pause('older', 70), pause('older still', 60), pause(text, 50)] });
    const d = H.decidePaused({ issue: c, comments: c.comments, nowMs: NOW });
    assert.deepEqual([d.action, d.kind], ['park', kind], text);
  }
});

test('decidePaused: the re-scope comment is not a machine comment, so the picker reads it as an answer', () => {
  const c = card();
  const rescope = { body: H.buildRescopeComment({ pauses: 3, lastPauseBody: 'x' }), createdAt: daysAgo(5) };
  assert.equal(pick.isMachineComment(rescope.body), false);
  const reopened = pick.pausedHistorySkipReason([rescope, ...c.comments], NOW, { priority: c.priority, pausedBacklog: true });
  assert.notEqual(reopened, 'paused-repeatedly');
});

test('decidePaused: waits while the re-scope is newer than the last pause, parks no-progress if it paused again', () => {
  const rescope = { body: H.buildRescopeComment({ pauses: 3, lastPauseBody: 'x' }), createdAt: daysAgo(10) };
  const pending = card({ comments: [rescope, ...card().comments] });
  assert.deepEqual(H.decidePaused({ issue: pending, comments: pending.comments, nowMs: NOW }), { action: 'leave', reason: 'rescope-pending' });
  const again = card({ comments: [
    pause('Paused again after the re-scope.', 2), pause('And again.', 3), pause('Third pause since.', 4), rescope, ...card().comments,
  ] });
  const d = H.decidePaused({ issue: again, comments: again.comments, nowMs: NOW });
  assert.deepEqual([d.action, d.kind], ['park', 'no-progress']);
});

test('decidePaused: idempotent and respects other holds', () => {
  const parked = card({ description: H.parkedDescription('Do the thing.', 'decision') });
  assert.equal(H.decidePaused({ issue: parked, comments: parked.comments, nowMs: NOW }).reason, 'already-parked');
  const held = card({ description: 'PARKED: waiting on the vendor contract signature.\n\nBody' });
  assert.equal(H.decidePaused({ issue: held, comments: held.comments, nowMs: NOW }).reason, 'has-park-hold');
  const fresh = card({ comments: [pause('one', 5)] });
  assert.equal(H.decidePaused({ issue: fresh, comments: fresh.comments, nowMs: NOW }).action, 'leave');
});

test('BRO-8925: a mac park is a MAC-ONLY Todo card, never the owner\'s row', () => {
  assert.equal(H.parkGoesToMacLane('mac'), true);
  for (const k of ['decision', 'cloud-cannot', 'paid-spend', 'no-progress']) assert.equal(H.parkGoesToMacLane(k), false, k);
  const desc = H.parkedDescription('Body.\n## Acceptance criteria\nVERIFY: node --test x.test.mjs', 'mac');
  assert.ok(!/\bowner\b/i.test(H.parkLine('mac')));
  assert.equal(hd.isAutomationParked(desc), false);
  // As the handler leaves it: Todo with the mac-only label.
  const issue = card({ description: desc, state: { name: 'Todo', type: 'unstarted' }, labels: { nodes: [{ name: 'mac-only' }] } });
  const row = categorizeBoard([issue], { now: new Date(NOW) }).cards[0].category;
  assert.ok(!['parked-real-block', 'parked-owner-wording', 'waiting-owner', 'paused'].includes(row), row);
});

test('park text: never mistaken for a machine park line, never says owner, files under the intended row', () => {
  const expectRow = { decision: 'parked-owner-wording', 'cloud-cannot': 'parked-real-block', 'paid-spend': 'parked-real-block', 'no-progress': 'parked-other' };
  for (const kind of Object.keys(expectRow)) {
    const desc = H.parkedDescription('Body of the card.', kind);
    assert.equal(hd.isAutomationParked(desc), false, `${kind}: would be auto-unparked after 3 days`);
    assert.ok(!/\bowner\b/i.test(H.parkLine(kind)), `${kind}: park text says owner`);
    const issue = card({ description: desc });
    const report = categorizeBoard([issue], { now: new Date(NOW) });
    const row = report.cards[0].category;
    assert.equal(row, expectRow[kind], `${kind} filed under ${row}`);
    assert.notEqual(row, 'paused', `${kind}: still shows as a silent Paused card`);
  }
});

test('planPaused: P0/P1 first, then oldest pause; caps defer the rest', () => {
  const mk = (n, priority, ageDays, text) => card({ id: `i${n}`, identifier: `BRO-${9100 + n}`, priority, comments: [pause('a', ageDays + 20), pause('b', ageDays + 10), pause(text, ageDays)] });
  const issues = [
    mk(1, 3, 40, 'plain'), mk(2, 1, 12, 'plain'), mk(3, 3, 15, 'plain'), mk(4, 3, 30, 'plain'), mk(5, 3, 50, 'DECISION NEEDED: approve the paid spend for this sweep?'),
  ];
  const plan = H.planPaused(issues, NOW, { maxRescope: 2, maxPark: 5 });
  const ids = plan.actions.map((a) => a.issue.identifier);
  assert.equal(ids[0], 'BRO-9102', 'P1 goes first');
  assert.equal(plan.actions.filter((a) => a.action === 'rescope').length, 2);
  assert.equal(plan.deferred, 2, '4 plain cards, cap 2');
  assert.ok(ids.includes('BRO-9105'), 'the parks are not starved by re-scopes');
});

test('deriveVerifyFromOutcome: only a CLASS-GUARD/PREVENTION line naming a test that exists on main', () => {
  const exists = (p) => p === 'scripts/tests/real-guard.test.mjs';
  const outcome = (line) => ({ description: '', comments: [{ body: `Outcome\n${line}\nCOUSINS: none`, createdAt: daysAgo(1) }] });
  assert.deepEqual(H.deriveVerifyFromOutcome(outcome('CLASS-GUARD: scripts/tests/real-guard.test.mjs'), exists), { cmd: 'node --test scripts/tests/real-guard.test.mjs', path: 'scripts/tests/real-guard.test.mjs' });
  assert.ok(H.deriveVerifyFromOutcome(outcome('PREVENTION: scripts/tests/real-guard.test.mjs'), exists));
  assert.equal(H.deriveVerifyFromOutcome(outcome('CLASS-GUARD: scripts/tests/missing.test.mjs'), exists), null, 'file not on main');
  assert.equal(H.deriveVerifyFromOutcome(outcome('CLASS-GUARD: ../outside/real-guard.test.mjs'), () => true), null, 'path escape');
  assert.equal(H.deriveVerifyFromOutcome(outcome('CLASS-GUARD: src/app/page.tsx'), () => true), null, 'not a test file');
  assert.equal(H.deriveVerifyFromOutcome(outcome('Added a nice test somewhere'), () => true), null, 'prose only');
});

test('planCloseOut: derives where it can, batches the rest, skips cards already handled', () => {
  const exists = (p) => p === 'scripts/tests/real-guard.test.mjs';
  const good = { identifier: 'BRO-9201', comments: [{ body: 'CLASS-GUARD: scripts/tests/real-guard.test.mjs', createdAt: daysAgo(1) }] };
  const bad = { identifier: 'BRO-9202', comments: [{ body: 'Outcome: done, trust me', createdAt: daysAgo(1) }] };
  const done = { identifier: 'BRO-9203', comments: [{ body: `${H.VERIFY_MARKER}\nVERIFY: node --test scripts/tests/real-guard.test.mjs`, createdAt: daysAgo(1) }, ...good.comments] };
  const plan = H.planCloseOut([good, bad, done], exists);
  assert.deepEqual(plan.derive.map((d) => d.card.identifier), ['BRO-9201']);
  assert.deepEqual(plan.underivable.map((c) => c.identifier), ['BRO-9202']);
  assert.equal(plan.skipped, 1);
  const batch = H.buildCloseOutBatch(plan.underivable, new Date(NOW));
  assert.ok(batch.title.startsWith(H.BATCH_TITLE_PREFIX));
  assert.ok(batch.body.includes('BRO-9202'));
});

test('board: the paused row has the handler, the handler is registered, and the gap list no longer holds it', () => {
  const paused = CATEGORIES.find((c) => c.key === 'paused');
  assert.deepEqual(paused.handlers, ['dead-end-card-handler']);
  assert.equal(HANDLERS['dead-end-card-handler'].mode, 'apply');
  assert.ok(!Object.hasOwn(KNOWN_GAPS, 'paused'));
  const wf = fs.readFileSync(path.join(REPO, HANDLERS['dead-end-card-handler'].workflow), 'utf8');
  assert.ok(wf.split('\n').some((l) => !l.trim().startsWith('#') && l.includes('node scripts/handle-dead-end-cards.js --apply')));
});

test('deriveVerifyFromOutcome: a retracted check is never re-armed; a card listed in a batch is not listed again', () => {
  const exists = () => true;
  const retracted = { description: '', comments: [
    { body: 'CLASS-GUARD: scripts/tests/real-guard.test.mjs', createdAt: daysAgo(3) },
    { body: 'VERIFY: retracted', createdAt: daysAgo(2) },
  ] };
  assert.equal(H.deriveVerifyFromOutcome(retracted, exists), null);
  const batched = { identifier: 'BRO-9301', comments: [{ body: `${H.BATCHED_MARKER}: BRO-9400.`, createdAt: daysAgo(1) }] };
  const plan = H.planCloseOut([batched], exists);
  assert.equal(plan.skipped, 1);
  assert.equal(plan.underivable.length, 0);
});

test('planCloseOut: a Done card the gate closed on PR-EVIDENCE is never batched (BRO-9087)', () => {
  const exists = (p) => p === 'scripts/tests/real-guard.test.mjs';
  // Shapes of the real batched cards: BRO-8999 (curl VERIFY + PR-EVIDENCE comment), BRO-8981 (escaped description).
  const commentEv = { identifier: 'BRO-9701', description: 'VERIFY: curl -s https://broadwayscorecard.com/ | grep -q x', comments: [
    { body: 'PR-EVIDENCE: merged deployed checked (https://github.com/thomaspryor/Broadwayscore/commit/caf751588b48202ab4cf6bd7f030e7b4a92d1959)', createdAt: daysAgo(1) }] };
  const descEv = { identifier: 'BRO-9702', description: 'Body\n\nPR\\-EVIDENCE: merged deployed checked (https://github.com/thomaspryor/Broadwayscore/commit/f6c839df13)', comments: [] };
  const noUrl = { identifier: 'BRO-9703', comments: [{ body: 'PR-EVIDENCE: none, data only', createdAt: daysAgo(1) }] };
  const bare = { identifier: 'BRO-9704', comments: [{ body: 'Outcome: done, trust me', createdAt: daysAgo(1) }] };
  // PR-EVIDENCE plus a named guard test: still worth a derived recheck VERIFY.
  const evPlusGuard = { identifier: 'BRO-9705', comments: [{ body: 'CLASS-GUARD: scripts/tests/real-guard.test.mjs\nPR-EVIDENCE: merged deployed checked (https://github.com/x/y/commit/abc1234)', createdAt: daysAgo(1) }] };
  // The In Review population (no skipProven): the closer already rejected these as 'no-evidence', so they stay listed.
  assert.equal(H.planCloseOut([commentEv, descEv], exists).underivable.length, 2, 'In Review cards are never hidden by PR-EVIDENCE');
  // A newer retraction beats an older URL, whatever order the API returns the comments in.
  const retracted = { identifier: 'BRO-9707', comments: [
    { body: 'PR-EVIDENCE: none, reverted', createdAt: daysAgo(1) },
    { body: 'PR-EVIDENCE: merged deployed checked (https://github.com/x/y/commit/abc1234)', createdAt: daysAgo(3) }] };
  assert.equal(H.planCloseOut([retracted], exists, { skipProven: true }).underivable.length, 1);
  const partial = { identifier: 'BRO-9708', comments: [{ body: 'PR-EVIDENCE: not merged yet, see https://github.com/x/y/pull/1', createdAt: daysAgo(1) }] };
  assert.equal(H.planCloseOut([partial], exists, { skipProven: true }).underivable.length, 1, 'partial claim is not proof');
  const plan = H.planCloseOut([commentEv, descEv, noUrl, bare, evPlusGuard], exists, { skipProven: true });
  assert.deepEqual(plan.underivable.map((c) => c.identifier), ['BRO-9703', 'BRO-9704']);
  assert.deepEqual(plan.derive.map((d) => d.card.identifier), ['BRO-9705']);
  assert.equal(plan.hasEvidence, 2);
  const selfTest = { identifier: 'BRO-9706', title: 'LIVE-API TEST (ignore, auto-closes): Expo free plan v2', comments: [] };
  assert.equal(H.planCloseOut([selfTest], exists).underivable.length, 0, 'self-test cards have no work product');
});

// BRO-9087, second round: the batch kept its own list of accepted proof and fell behind the Done gate (BRO-10407).
const gate = require('../lib/linear-done-gate.js');
const COMMIT = 'https://github.com/thomaspryor/Broadwayscore/commit/caf751588b48202ab4cf6bd7f030e7b4a92d1959';
// One card per kind of proof the gate accepts. Shapes of real cards: BRO-8999, BRO-9961.
const GATE_PROOF = {
  'pr-merged-deployed-checked': { title: 'A fix', body: `PR-EVIDENCE: merged deployed checked (${COMMIT})` },
  'release-run-evidence': { title: 'Ship app main 8b64e95 once the full simulator suite passes (held release from BRO-9886)',
    body: 'Closing on the release run.\n\nRELEASE-EVIDENCE: https://github.com/thomaspryor/BroadwayScorecard-app/actions/runs/51997008101\n\nFOLLOW-UPS: none' },
};
const closedCard = (n, title, body, over = {}) => ({ identifier: `BRO-98${n}`, title, description: 'Body', completedAt: daysAgo(0.5),
  comments: [{ body, createdAt: new Date(NOW - 0.5 * 86400000 - 1000).toISOString() }], ...over });
const listed = (c) => H.planCloseOut([c], () => false, { skipProven: true }).underivable.length === 1;

test('BRO-9087: a Done card carrying any proof the Done gate accepts is never listed in a close-out batch', () => {
  const yes = { verifyEvidence: () => ({ verified: true }), verifyCmdEvidence: () => ({ allowed: true }), verifyReleaseRun: () => ({ allowed: true, reason: 'ok' }) };
  for (const [verdict, { title, body }] of Object.entries(GATE_PROOF)) {
    assert.equal(gate.evidenceForDone({ targetStateType: 'completed', title, description: 'Body', commentText: body, ...yes }).verdict, verdict, 'fixture: the gate accepts it');
    assert.equal(listed(closedCard('01', title, body)), false, verdict);
  }
  // The gate also takes a bare commit id with no link.
  assert.equal(listed(closedCard('02', 'A fix', 'PR-EVIDENCE: merged deployed checked caf751588b48202ab4')), false);
  assert.equal(listed(closedCard('03', 'A fix', 'PR-EVIDENCE: merged deployed checked')), true, 'three words naming no commit are not proof');
  // Release evidence counts only on a release card, as in the gate.
  assert.equal(listed(closedCard('04', 'A fix', GATE_PROOF['release-run-evidence'].body)), true);
});

test('BRO-9087: every *-EVIDENCE marker the Done gate reads has a case above', () => {
  const src = ['linear-done-gate.js', 'release-run-evidence.js', 'linear-pr-evidence.js', 'done-semantics-gate.js']
    .map((f) => fs.readFileSync(path.join(REPO, 'scripts/lib', f), 'utf8')).join('\n');
  const markers = [...new Set(src.match(/\b[A-Z]+-EVIDENCE\b/g))].sort();
  const covered = Object.values(GATE_PROOF).map((p) => p.body.match(/\b[A-Z]+-EVIDENCE\b/)[0]).sort();
  assert.deepEqual(markers, covered, 'a new kind of proof needs a GATE_PROOF case here');
});

test('BRO-9087: a forced close with a written reason is settled; the kill switch, an old force or no proof is still listed', () => {
  // Real closes: BRO-10356 (comment ends with the line), BRO-8867 (the line alone).
  const forced = 'Outcome: nothing exposed.\n\nDONE-GATE-BYPASS: mechanism=force target=Done reason=read-only check with no code change';
  assert.equal(listed(closedCard('11', 'Check keys', forced)), false);
  assert.equal(listed(closedCard('12', 'Check keys', 'DONE-GATE-BYPASS: mechanism=env-disabled target=Done')), true);
  const earlierClose = [{ body: forced, createdAt: daysAgo(9) }, { body: 'Reopened, then closed by hand.', createdAt: daysAgo(1) }];
  assert.equal(listed(closedCard('13', 'Check keys', '', { comments: earlierClose })), true, 'a force from an earlier close proves nothing about this one');
  assert.equal(listed(closedCard('14', 'Check keys', 'Outcome: done, trust me')), true);
});

test('BRO-9087: a PR-EVIDENCE line posted after the close has the last word', () => {
  const at = (h) => new Date(NOW - 0.5 * 86400000 + h * 3600000).toISOString();
  const good = { body: GATE_PROOF['pr-merged-deployed-checked'].body, createdAt: at(-0.01) };
  assert.equal(listed(closedCard('21', 'A fix', '', { comments: [good, { body: 'PR-EVIDENCE: none, reverted', createdAt: at(1) }] })), true);
  assert.equal(listed(closedCard('22', 'A fix', '', { comments: [{ body: 'Done.', createdAt: at(-0.01) }, { ...good, createdAt: at(1) }] })), false);
  const forced = { body: 'DONE\\-GATE\\-BYPASS: mechanism=force target=Done reason=read-only check', createdAt: at(-0.01) };
  assert.equal(listed(closedCard('23', 'A fix', '', { comments: [forced] })), false, 'Linear escapes are read through');
  assert.equal(listed(closedCard('24', 'A fix', '', { comments: [forced, { body: 'PR-EVIDENCE: none, reverted', createdAt: at(1) }] })), true, 'a retraction beats a force');
  // A check retracted after the close leaves nothing to verify.
  assert.equal(listed(closedCard('25', 'A fix', '', { comments: [{ body: 'VERIFY: node --test scripts/tests/dead-end-card-handler.test.mjs', createdAt: at(-0.01) }, { body: 'VERIFY: retracted', createdAt: at(1) }] })), true);
  // Someone else commenting between the closing comment and the state move does not hide the release run.
  const rel = GATE_PROOF['release-run-evidence'];
  assert.equal(listed(closedCard('26', rel.title, '', { comments: [{ body: rel.body, createdAt: at(-0.02) }, { body: 'Acknowledged.', createdAt: at(-0.01) }] })), false);
  const both = { body: `${good.body}\n${rel.body}`, createdAt: at(-0.02) };
  assert.equal(listed(closedCard('27', rel.title, '', { comments: [both, { body: 'PR-EVIDENCE: none, reverted', createdAt: at(-0.01) }] })), true, 'a newer retraction stays newer');
});

test('planCloseOut: the verify cap applies to the remaining budget', () => {
  const exists = () => true;
  const mk = (n) => ({ identifier: `BRO-95${n}`, comments: [{ body: 'CLASS-GUARD: scripts/tests/real-guard.test.mjs', createdAt: daysAgo(1) }] });
  const plan = H.planCloseOut([mk(1), mk(2), mk(3)], exists, { maxVerify: 2 });
  assert.equal(plan.derive.length, 2);
});

test('park text: owner-hold-sweep never releases a handler park back to the picker (that would loop)', () => {
  const sweep = require('../lib/owner-hold-sweep.js');
  const old = NOW - 40 * 86400000;
  for (const kind of ['decision', 'mac', 'cloud-cannot', 'paid-spend', 'no-progress']) {
    const issue = { identifier: 'BRO-9601', title: 't', priority: 3, description: H.parkedDescription('Body.', kind),
      updatedAt: new Date(old).toISOString(), createdAt: new Date(old - 1e9).toISOString(), state: { name: 'Paused', type: 'backlog' }, comments: { nodes: [] } };
    assert.notEqual(sweep.classifyHold(issue, { now: new Date(NOW) }).action, 'release', kind);
  }
});

// BRO-8498 follow-up: a decision park must reach the owner's list, and a technical question must not park.
// Live pause bodies (2026-11-29), shortened only where marked.
const LIVE = {
  'BRO-2255': 'Not started: a corpus-wide sweep is about 2,800 live Bright Data SERP lookups plus a per-flip manual corroboration. That is a bulk paid scrape, so it waits for the owner to approve the spend. DECISION NEEDED: approve roughly 2,800 SERP queries (cost to be estimated from fetchPage rates), or restrict the sweep to open and recent shows first.',
  'BRO-518': "Remaining half is the git filter-repo force-push of the public repo's history, which is irreversible and breaks every open worktree and branch. DECISION NEEDED: Rewrite the public repo's git history to remove the old contest-entrant email from a few past commits? Why this is your call: it force-pushes main of a public repo, invalidates every open branch and worktree, and cannot be undone. Option A - Rewrite in a quiet window: removes the email from history / needs all sessions paused. Option B - Leave history as is: no disruption / the email stays readable in a few old commits. My recommendation: B unless that person asks for removal. Default: Option B, card stays Paused.",
  'BRO-5075': "DECISION NEEDED: apply the six already-landed data plans (bro-5075, -b..-f) via execute-approved-fix.yml mode=apply? They repair 37 review urls in place and delete 90 private review files (none are live today). Why this is the owner's call: bulk deletes of private review data are irreversible from here and an earlier session's apply was refused by the permission classifier. Option A, apply all six: audit goes to 0 / 90 files removed from the private repo (git history keeps them). Option B, apply only the 37 repairs and keep the 90 files: nothing deleted / audit stays nonzero. My recommendation: A, because none of the 90 is live and the rebuild already excludes them. Default: nothing is applied and the card stays paused. Re-verified today: audit still reports 122 non-absolute urls.",
  'BRO-6380': "Code is live on main; still waiting on the owner's answer to the 2026-10-28 DECISION NEEDED (may the site's server hold the Supabase service key). DECISION NEEDED: add SUPABASE_SERVICE_ROLE_KEY to Vercel production? Default: page stays 'temporarily unavailable'.",
  'BRO-4081': "Cannot run from cloud: the dispatch ledger (scripts/lib/dispatch-ledger.js readEntries) is Mac-local and returns 0 rows here, so the 18 stale-ledger cards cannot be listed. Needs the Mac's ledger; no owner decision.",
};
const livePauses = (id) => [pause('earlier', 40), pause('earlier still', 30), pause(LIVE[id], 20)];

test('classifyBlocker on live pause bodies: owner calls park, a technical or recoverable question is re-scoped, "no owner decision" is not a decision', () => {
  assert.equal(H.classifyBlocker(LIVE['BRO-2255']), 'decision', 'money');
  assert.equal(H.classifyBlocker(LIVE['BRO-518']), 'decision', 'irreversible public rewrite');
  assert.equal(H.classifyBlocker(LIVE['BRO-6380']), 'decision', 'service key');
  assert.equal(H.classifyBlocker(LIVE['BRO-5075']), null, 'recoverable data cleanup is a worker slice');
  assert.equal(H.classifyBlocker(LIVE['BRO-4081']), 'mac', 'the negated "no owner decision" is not a decision (and Mac-local work is the Mac lane, BRO-8925)');
  const c = card({ comments: livePauses('BRO-5075') });
  assert.equal(H.decidePaused({ issue: c, comments: c.comments, nowMs: NOW }).action, 'rescope');
});

test('a decision park writes the question into the description, so it shows under "Waiting on your answer"', () => {
  const { findOwnerDecisions } = require('../lib/owner-decision-notify.js');
  for (const id of ['BRO-2255', 'BRO-518', 'BRO-6380']) {
    const c = card({ identifier: id, comments: livePauses(id) });
    const d = H.decidePaused({ issue: c, comments: c.comments, nowMs: NOW });
    assert.equal(d.kind, 'decision', id);
    const parked = card({ identifier: id, comments: c.comments, description: H.parkedDescription('Body.', 'decision', d.block) });
    assert.equal(hd.isAutomationParked(parked.description), false, id);
    assert.equal(findOwnerDecisions([parked]).length, 1, `${id}: question not found in description`);
    const row = categorizeBoard([parked], { now: new Date(NOW) }).cards[0].category;
    // BRO-8861: "waiting on your answer" needs a block the owner emailer would send. A thin pause-report
    // question lands in "question needs rewording" instead, so the pile never claims the owner was asked.
    const thin = require('../lib/owner-decision-email.js').clarityHold({ question: findOwnerDecisions([parked])[0].question, description: parked.description });
    assert.equal(row, thin ? 'owner-question-unclear' : 'waiting-owner', `${id} filed under ${row}`);
  }
  const bare = card({ description: H.parkedDescription('Body.', 'decision') });
  assert.equal(findOwnerDecisions([bare]).length, 0, 'premise: the old park (no block) never reached the list');
});

test('surface: an earlier decision park gets its question written in once, never twice', () => {
  const old = card({ identifier: 'BRO-518', comments: livePauses('BRO-518'), description: H.parkedDescription('Body.', 'decision') });
  const d = H.decidePaused({ issue: old, comments: old.comments, nowMs: NOW });
  assert.equal(d.action, 'surface');
  const next = H.surfacedDescription(old.description, d.block);
  assert.match(next, /DECISION NEEDED: Rewrite the public repo/);
  assert.equal(H.surfacedDescription(next, d.block), next, 'idempotent');
  const done = card({ identifier: 'BRO-518', comments: old.comments, description: next });
  assert.equal(H.decidePaused({ issue: done, comments: done.comments, nowMs: NOW }).reason, 'already-parked');
  const plan = H.planPaused([old], NOW, { maxSurface: 0 });
  assert.equal(plan.actions.length, 0);
  assert.equal(plan.deferred, 1);
});

test('Linear stores the park line with escaped brackets: the marker is still found (idempotent) and the question still surfaces', () => {
  const escaped = H.parkedDescription('Body.', 'decision').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
  assert.ok(!escaped.includes(H.PARK_MARKER), 'premise: the raw text no longer contains the marker');
  assert.ok(H.hasParkMarker(escaped));
  const c = card({ identifier: 'BRO-6396', comments: livePauses('BRO-518'), description: escaped });
  assert.equal(H.decidePaused({ issue: c, comments: c.comments, nowMs: NOW }).action, 'surface');
  const plain = card({ comments: livePauses('BRO-4081'), description: escaped.replace(/DECISION NEEDED/g, 'x') });
  assert.notEqual(H.decidePaused({ issue: plain, comments: plain.comments, nowMs: NOW }).action, 'park', 'an escaped park is never parked twice');
});

test('isOwnerCall: "not recoverable" stays an owner call; surfacing never rewrites the rest of the stored description', () => {
  assert.equal(H.isOwnerCall('Delete the archive? It is not recoverable.'), true);
  assert.equal(H.isOwnerCall('Delete the archive? Git history keeps it.'), false);
  const stored = 'PARKED: \\[dead-end-handler BRO-8498\\] Waits on a written decision (see the DECISION NEEDED in its last pause report). Comment on the card to reopen it.\n\nKeep \\*this\\* escape.';
  const next = H.surfacedDescription(stored, H.extractDecisionBlock(LIVE['BRO-6380']));
  assert.ok(next.endsWith('Keep \\*this\\* escape.'), 'the body is untouched');
  assert.match(next, /DECISION NEEDED: add SUPABASE_SERVICE_ROLE_KEY/);
});

// Exercise the real CLI in its own process. Only the private services are
// replaced. In particular, fileRouteBatch must still recognize the private
// console.error marker, even with the public console restricted.
function installOfflineClients() {
  const { appendFileSync } = require('node:fs');
  const { CASE, LEDGER } = process.env;
  const privateText = 'fixture-value $123.45\n::warning::fixture-value';
  const record = (...args) => appendFileSync(LEDGER, JSON.stringify(args) + '\n');
  const replace = (file, exports) => {
    const id = require.resolve(process.cwd() + '/scripts/lib/' + file);
    require.cache[id] = { id, filename: id, loaded: true, exports };
  };
  const item = n => ({
    id: 'fixture-id-' + n, identifier: 'BRO-990' + n, title: privateText, priority: 3,
    state: { type: 'backlog', name: 'Paused' }, labels: { nodes: [] },
    description: privateText, comments: { nodes: [] },
  });
  const usage = require(process.cwd() + '/scripts/lib/linear-usage-ledger.js');
  const operation = 'query Check { issues { nodes { id } } }';
  const request = () => usage.trackedFetch('offline:', { body: privateText }, operation, async () => ({ status: 200 }));
  let first = true;
  const paused = item(1);
  paused.comments.nodes = [50, 60, 70].map(d => ({
    createdAt: new Date(Date.now() - d * 86400000).toISOString(),
    body: '**Session report (paused)** The scraper keys absent in the cloud lane, needs the Mac. ' + privateText,
  }));
  const review = { ...item(2), state: { name: 'In Review' }, description: 'CLASS-GUARD: scripts/lib/exit-flushed.test.mjs' };
  replace('linear-client.js', {
    async graphql(query) {
      if (first) {
        first = false;
        await request();
        usage.recordRateLimitedBody(operation);
        console.log('[linear-ledger] ' + privateText);
        console.error('[linear-request] ' + privateText);
      }
      console.warn(privateText);
      if (CASE === 'read') throw new Error(privateText);
      if (query.includes('issue(id:')) return { issue: item(3) };
      const nodes = query.includes('In Review') ? [review] : [paused];
      return { issues: { nodes: CASE === 'fatal' ? [null] : nodes, pageInfo: {} } };
    },
    getIssue: () => CASE === 'changed' ? null : paused,
    getTeam: () => ({ id: 'team', states: { nodes: [{ id: 'todo', name: 'Todo', type: 'unstarted' }] } }),
    updateIssue: (...args) => record('update', ...args),
    findOrCreateLabel() { if (CASE === 'errors') throw new Error(privateText); return { id: 'label' }; },
    addLabelToIssue: (...args) => record('label', ...args),
    createComment(...args) {
      if (CASE === 'partial' && args[0] === paused.id) throw new Error(privateText);
      if (CASE === 'errors' && args[0] === review.id) throw new Error(privateText);
      record('comment', ...args);
    },
    searchIssues: () => CASE === 'existing' ? item(4) : null,
  });
  replace('linear-recheck-source.js', { fetchRecentlyCompletedLinearCandidates: () => ({ cards: [{ id: 'fixture-id-3' }] }) });
  const route = require(process.cwd() + '/scripts/lib/recheck-route.js');
  const file = route.fileRouteBatch;
  route.fileRouteBatch = opts => file({
    ...opts, timeoutMs: CASE === 'late' ? 10 : 5000,
    linearBrainMain: async args => {
      record('batch', args);
      console.log(privateText);
      if (CASE === 'errors') throw new Error(privateText);
      if (CASE === 'late') {
        await new Promise(resolve => setTimeout(resolve, 60));
        console.error(privateText);
        await request();
        record('late');
        process.exit(2);
      }
      console.error('__BOARD_CARD_ID__=BRO-9904 ' + privateText);
      if (CASE === 'unconfirmed') throw ''; // Actual router returns filed:false with an id and a falsy error.
      process.exit(0);
    },
  });
}

function runHandler(t, scenario, args = ['--apply']) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'dead-end-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const setup = path.join(dir, 'clients.cjs');
  const summary = path.join(dir, 'summary.md');
  const ledger = path.join(dir, 'changes');
  const usage = path.join(dir, 'usage');
  fs.writeFileSync(setup, '(' + installOfflineClients.toString() + ')();');
  const child = spawnSync(process.execPath, ['--require', setup, 'scripts/handle-dead-end-cards.js', ...args], {
    cwd: REPO, encoding: 'utf8', timeout: 15000,
    env: {
      CASE: scenario, LEDGER: ledger, GITHUB_STEP_SUMMARY: summary, GITHUB_ACTIONS: 'true',
      LINEAR_USAGE_LEDGER_FILE: usage, GITHUB_WORKFLOW: 'Offline',
    },
  });
  assert.ifError(child.error);
  let md = fs.existsSync(summary) ? fs.readFileSync(summary, 'utf8') : '';
  const writes = fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const usageText = fs.existsSync(usage) ? fs.readFileSync(usage, 'utf8') : '';
  for (const stream of [child.stdout, child.stderr, md, usageText]) {
    assert.doesNotMatch(stream, /fixture-|BRO-\d+|\$123|node --test|\.test\.mjs|__BOARD_CARD_ID__/);
  }
  const { parseLedgerLines } = require('../linear-usage-report.js');
  const requests = scenario === 'late' ? 2 : 1;
  const caller = 'handle-dead-end-cards.js|Offline';
  for (const stream of [child.stderr, md, usageText]) {
    assert.deepEqual(parseLedgerLines(stream).map(r => [r.caller, r.requests, r.rateLimited]), [[caller, requests, 1]]);
  }
  const lines = child.stderr.trimEnd().split('\n');
  const attempts = lines.filter(l => l.startsWith('[linear-request] ')).map(l => JSON.parse(l.slice(17)));
  assert.deepEqual(attempts.map(r => r.requests), requests === 2 ? [1, 1, 2] : [1, 1]);
  assert.ok(attempts.every(r => r.caller === caller && r.operation === 'query Check'));
  const total = lines.find(l => l.startsWith('[linear-ledger] '));
  assert.ok(md.endsWith(total + '\n'));
  md = md.slice(0, -(total.length + 1));
  const warnings = lines.filter(l => l !== '[dead-end] dependency diagnostic withheld' &&
    l !== total && !l.startsWith('[linear-request] ')).map(l => l + '\n').join('');
  if (scenario === 'read' || scenario === 'fatal') {
    assert.deepEqual([child.status, child.stdout, md, writes], [3, '', '', []]);
    assert.match(warnings, /^\[dead-end\] (could not read Linear|handler failed)\n$/);
    return;
  }
  assert.equal(child.status, 0, child.stderr);
  const report = JSON.parse(child.stdout);
  assert.equal(md, '\n### Dead-end card handler\n```json\n' + child.stdout + '```\n');
  return { report, writes, warnings };
}

test('public output contains only typed counts in plan, census and apply, with private writes unchanged', t => {
  for (const args of [[], ['--apply', '--census'], ['--apply']]) {
    const { report, writes, warnings } = runHandler(t, 'ok', args);
    const active = args.includes('--apply') && !args.includes('--census');
    const applied = Number(active);
    assert.equal(warnings, '');
    assert.equal(new Date(report.generatedAt).toISOString(), report.generatedAt);
    assert.deepEqual(report, {
      generatedAt: report.generatedAt, apply: args.includes('--apply'), census: args.includes('--census'),
      paused: { open: 1, planned: 1, deferred: 0, park: 1, rescope: 0, surface: 0 },
      inReview: { total: 1, noEvidence: 1, derivable: 1, underivable: 0 },
      done: { dropped: 1, derivable: 0, closedWithProof: 0, underivable: 1 },
      applied: { park: applied, surface: 0, rescope: 0, verify: applied, batch: applied, batchExists: 0, changed: 0 },
      failed: 0, partialParks: 0, labelWarnings: 0, batchErrors: 0, batchUncertain: 0,
    });
    if (!active) { assert.deepEqual(writes, []); continue; }
    assert.deepEqual(writes.map(w => w[0]), ['update', 'label', 'comment', 'comment', 'batch', 'comment']);
    assert.equal(writes[0][2].stateId, 'todo');
    assert.match(writes[3][2], /^VERIFY: node --test scripts\/lib\/exit-flushed\.test\.mjs/);
    assert.ok(writes[4][1].some(a => a.includes('fixture-value')));
    assert.equal(writes[5][2], H.BATCHED_MARKER + ': BRO-9904.');
  }
});

test('read and fatal errors stay nonzero without echoing private diagnostics', t => {
  runHandler(t, 'read');
  runHandler(t, 'fatal');
});

test('operation, label and routing errors stay visible without exposing raw text', t => {
  const { report, writes, warnings } = runHandler(t, 'errors');
  assert.equal(report.labelWarnings, 1);
  assert.equal(report.batchErrors, 1);
  assert.equal(report.failed, 2);
  assert.deepEqual([report.applied.verify, report.applied.batch, report.applied.park], [0, 0, 1]);
  assert.equal(warnings.match(/^::warning::dead-end /gm)?.length, 3);
  assert.equal(writes.filter(w => w[0] === 'comment').length, 1);
});

test('timed-out filing is uncertain, never retried or marked, even if the client exits late', t => {
  const { report, writes, warnings } = runHandler(t, 'late');
  assert.deepEqual([report.applied.batch, report.batchUncertain, report.batchErrors], [0, 1, 0]);
  assert.match(warnings, /^::warning::dead-end .*uncertain/);
  assert.deepEqual(writes.slice(4).map(w => w[0]), ['batch', 'late']);
  const existing = runHandler(t, 'existing');
  assert.equal(existing.report.applied.batchExists, 1);
  assert.equal(existing.writes.length, 4);
  const changed = runHandler(t, 'changed');
  assert.equal(changed.report.applied.changed, 1);
  assert.deepEqual(changed.writes.map(w => w[0]), ['comment', 'batch', 'comment']);
});

test('partial parks and an id printed before an unsuccessful exit are not full successes', t => {
  const { report, writes } = runHandler(t, 'partial');
  assert.deepEqual([report.applied.park, report.partialParks, report.failed], [0, 1, 1]);
  assert.equal(writes.filter(w => w[0] === 'update').length, 1);
  const uncertain = runHandler(t, 'unconfirmed');
  assert.deepEqual([uncertain.report.applied.batch, uncertain.report.batchUncertain], [0, 1]);
  assert.deepEqual(uncertain.writes.slice(4).map(w => w[0]), ['batch']);
});

test('importing the handler leaves the caller console alone', () => {
  const original = { ...console };
  require('../handle-dead-end-cards.js');
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) assert.equal(console[name], original[name]);
});
