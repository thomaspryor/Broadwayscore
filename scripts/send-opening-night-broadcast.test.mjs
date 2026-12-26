import { test, afterEach } from 'node:test';
import { guardProcessExit } from '../tests/helpers/process-exit-guard.mjs';
// Same class as tests/unit/linear-next.test.mjs: this file stubs process.exit,
// but code under test can also signal failure with `process.exitCode = 1`,
// which a per-test finally cannot restore because it lives on the runner's own
// process. node --test then fails the whole FILE with no named failing subtest.
// Resetting after each test clears only that leak; a genuinely failing test
// still fails the file (verified).
afterEach(() => {
  process.exitCode = 0;
});

// BRO-2647: turn any unstubbed process.exit into a NAMED failing subtest
// instead of a decapitated TAP stream. See tests/helpers/process-exit-guard.mjs.
guardProcessExit();

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const mod = require('./send-opening-night-broadcast.js');
const {
  recordDraftCompletion, SYNC_REPO, SYNC_REMOTE_PATH, SENT_PATH,
  findShowsMissingConsensus, filterShowsWithConsensus, findRecentlyOpenedShows,
} = mod;

// Stubs process.exit so filterShowsWithConsensus's exit path can be observed
// without actually killing the test runner. process.exit itself doesn't throw,
// so real code after the call would keep running in prod — the sentinel throw
// here is a test-only device to unwind the stack and catch the exit code.
function withStubbedExit(fn) {
  const realExit = process.exit;
  const realError = console.error;
  const calls = { exitCodes: [], errors: [] };
  process.exit = (code) => { calls.exitCodes.push(code); throw new Error('__EXIT__'); };
  console.error = (...args) => { calls.errors.push(args.join(' ')); };
  try {
    fn(calls);
  } catch (err) {
    if (err.message !== '__EXIT__') throw err;
  } finally {
    process.exit = realExit;
    console.error = realError;
  }
  return calls;
}

// BRO-60: real Resend draft creation called saveSentData() (local disk only) but
// never syncTrackerToOrigin() — only the --send-to preview path synced. A
// CLI-created draft's completed:true state was invisible to origin/main until
// the next scheduled CI commit, the same class of divergence that caused the
// 2026-04-11 duplicate-preview incident on the preview path.
//
// This spins up a fake `gh` binary on PATH that stands in for origin/main:
// `gh api repos/OWNER/REPO/contents/PATH?ref=main` reads a local "remote" file,
// `gh api --method PUT ... --input FILE` writes it back. That lets the test
// assert real origin state after recordDraftCompletion() runs, without any
// network access or touching the real gh CLI / real repo.

function makeFakeGh(remoteFile) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-gh-bin-'));
  const ghPath = path.join(binDir, 'gh');
  const script = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const remoteFile = ${JSON.stringify(remoteFile)};

if (args[0] === 'auth' && args[1] === 'status') {
  process.exit(0);
}

if (args[0] === 'api') {
  const rest = args.slice(1);
  const methodIdx = rest.indexOf('--method');
  if (methodIdx !== -1 && rest[methodIdx + 1] === 'PUT') {
    const inputIdx = rest.indexOf('--input');
    const inputFile = rest[inputIdx + 1];
    const payload = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
    const content = Buffer.from(payload.content, 'base64').toString('utf8');
    fs.writeFileSync(remoteFile, content);
    fs.writeFileSync(remoteFile + '.sha', 'sha-' + Date.now());
    process.stdout.write(JSON.stringify({ content: { sha: 'sha-' + Date.now() } }));
    process.exit(0);
  }
  // GET repos/OWNER/REPO/contents/PATH?ref=main
  let existing = '{"shows":{}}';
  let sha = 'initial-sha';
  if (fs.existsSync(remoteFile)) existing = fs.readFileSync(remoteFile, 'utf8');
  if (fs.existsSync(remoteFile + '.sha')) sha = fs.readFileSync(remoteFile + '.sha', 'utf8');
  process.stdout.write(JSON.stringify({ sha, content: Buffer.from(existing, 'utf8').toString('base64') }));
  process.exit(0);
}
process.exit(1);
`;
  fs.writeFileSync(ghPath, script);
  fs.chmodSync(ghPath, 0o755);
  return binDir;
}

function withFakeOrigin(fn) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ons-origin-'));
  const remoteFile = path.join(workDir, 'origin-opening-night-sent.json');
  const binDir = makeFakeGh(remoteFile);

  const savedPath = process.env.PATH;
  const savedGithubActions = process.env.GITHUB_ACTIONS;
  process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;
  delete process.env.GITHUB_ACTIONS;

  // Prevent recordDraftCompletion's saveSentData() from clobbering the real
  // data/opening-night-sent.json tracker file — divert only that exact path.
  const realWriteFileSync = fs.writeFileSync;
  const localWrites = [];
  fs.writeFileSync = (filePath, data, ...rest) => {
    if (filePath === SENT_PATH) {
      localWrites.push(data);
      return undefined;
    }
    return realWriteFileSync.call(fs, filePath, data, ...rest);
  };

  try {
    return fn({ remoteFile, localWrites });
  } finally {
    fs.writeFileSync = realWriteFileSync;
    process.env.PATH = savedPath;
    if (savedGithubActions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = savedGithubActions;
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

test('recordDraftCompletion: syncs completed:true to origin on draft creation, not just preview', () => {
  withFakeOrigin(({ remoteFile }) => {
    const sentData = { shows: {} };
    const showsForEmail = [{ showId: 'giant-2026', reviewCount: 12 }];

    recordDraftCompletion(sentData, 'broadway:giant-2026', showsForEmail, {
      draftId: 'draft_abc123',
      draftUrl: 'https://resend.com/broadcasts/draft_abc123',
      method: 'resend-draft',
      reviewCount: 12,
    });

    assert.ok(fs.existsSync(remoteFile), 'expected recordDraftCompletion to push a file to origin/main');
    const origin = JSON.parse(fs.readFileSync(remoteFile, 'utf8'));

    const byBroadcastKey = origin.shows['broadway:giant-2026'];
    assert.ok(byBroadcastKey, 'origin state missing the broadcastKey entry');
    assert.equal(byBroadcastKey.completed, true);
    assert.equal(byBroadcastKey.draftId, 'draft_abc123');
    assert.equal(byBroadcastKey.draftStatus, 'draft');

    const byShowId = origin.shows['giant-2026'];
    assert.ok(byShowId, 'origin state missing the per-show entry');
    assert.equal(byShowId.completed, true);
    assert.equal(byShowId.broadcastKey, 'broadway:giant-2026');
  });
});

test('recordDraftCompletion: merges with pre-existing origin state instead of overwriting it', () => {
  withFakeOrigin(({ remoteFile }) => {
    fs.writeFileSync(remoteFile, JSON.stringify({
      shows: { 'broadway:other-show-2026': { completed: true, draftId: 'draft_other' } },
    }));
    fs.writeFileSync(remoteFile + '.sha', 'preexisting-sha');

    const sentData = { shows: {} };
    recordDraftCompletion(sentData, 'broadway:giant-2026', [{ showId: 'giant-2026', reviewCount: 5 }], {
      draftId: 'draft_new',
      draftUrl: 'https://resend.com/broadcasts/draft_new',
      method: 'resend-draft',
      reviewCount: 5,
    });

    const origin = JSON.parse(fs.readFileSync(remoteFile, 'utf8'));
    assert.ok(origin.shows['broadway:other-show-2026'], 'pre-existing origin entry was dropped, not merged');
    assert.ok(origin.shows['broadway:giant-2026'], 'new draft entry missing from merged origin state');
  });
});

test('recordDraftCompletion: still saves locally (SENT_PATH) in addition to syncing', () => {
  withFakeOrigin(({ localWrites }) => {
    const sentData = { shows: {} };
    recordDraftCompletion(sentData, 'broadway:giant-2026', [{ showId: 'giant-2026', reviewCount: 5 }], {
      draftId: 'draft_local',
      draftUrl: 'https://resend.com/broadcasts/draft_local',
      method: 'resend-draft',
      reviewCount: 5,
    });

    assert.equal(localWrites.length, 1, 'expected exactly one local saveSentData() write');
    const saved = JSON.parse(localWrites[0]);
    assert.equal(saved.shows['broadway:giant-2026'].draftId, 'draft_local');
  });
});

test('SYNC_REPO / SYNC_REMOTE_PATH point at the private data repo root (sanity check for the fake-gh harness)', () => {
  assert.equal(SYNC_REPO, 'thomaspryor/broadway-scorecard-data');
  assert.equal(SYNC_REMOTE_PATH, 'opening-night-sent.json');
});

// BRO-227: gate-logic.ts getTriggerCopy() promises subscribers "the CriticScore and a
// one-line critics' verdict. Nothing else." Previously the script only console.warn'd
// when critic-consensus.json was missing for a show and continued to create/send the
// draft anyway, breaking that promise. These prove it now drops that show instead —
// PER SHOW, not the whole batch (adversarial review 2026-08-26 caught the first version
// blocking an entire coalesced multi-show run over one straggler, reopening the exact
// same-night-batch bug the workflow's own readiness_gate was rewritten to fix on
// 2026-04-08 — see .github/workflows/opening-night-broadcast.yml's readiness_gate step).

test('findShowsMissingConsensus: flags shows with no consensusText', () => {
  const shows = [
    { showId: 'giant-2026', showTitle: 'Giant', consensusText: 'Critics are raving.' },
    { showId: 'other-2026', showTitle: 'Other Show', consensusText: null },
  ];
  const missing = findShowsMissingConsensus(shows);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].showId, 'other-2026');
});

test('findShowsMissingConsensus: empty when every show has consensus', () => {
  const shows = [
    { showId: 'giant-2026', showTitle: 'Giant', consensusText: 'Critics are raving.' },
  ];
  assert.equal(findShowsMissingConsensus(shows).length, 0);
});

test('filterShowsWithConsensus: exits non-zero and does not return when the ONLY show lacks consensus', () => {
  const showsForEmail = [
    { showId: 'giant-2026', showTitle: 'Giant', consensusText: null },
  ];
  const calls = withStubbedExit(() => {
    filterShowsWithConsensus(showsForEmail);
    assert.fail('filterShowsWithConsensus should not return when nothing in the batch has consensus');
  });
  assert.deepEqual(calls.exitCodes, [1], 'expected exactly one process.exit(1) call');
  assert.ok(
    calls.errors.some(msg => msg.includes('Giant')),
    'expected the missing show to be named in the error output'
  );
});

test('filterShowsWithConsensus: does not exit when every show has consensus, returns input unchanged', () => {
  const showsForEmail = [
    { showId: 'giant-2026', showTitle: 'Giant', consensusText: 'Critics are raving.' },
  ];
  const calls = withStubbedExit(() => {
    const result = filterShowsWithConsensus(showsForEmail);
    assert.deepEqual(result, showsForEmail);
  });
  assert.deepEqual(calls.exitCodes, [], 'expected no process.exit call when consensus is present');
});

// BRO-159: findRecentlyOpenedShows' Broadway branch used to be a denylist
// (exclude off-broadway/regional/London), so any future category value —
// e.g. an enumerated 'off-off-broadway' — would default to Broadway-eligible
// and reach real Broadway subscribers. Now it's an allowlist (category must
// equal 'broadway' exactly), matching the West End branch's existing shape.
test('findRecentlyOpenedShows: a hypothetical off-off-broadway category is NOT Broadway-broadcast-eligible', () => {
  const today = new Date().toISOString().slice(0, 10);
  const shows = [
    { showId: 'oob-show', status: 'open', openingDate: today, category: 'off-off-broadway', type: 'play' },
  ];
  const result = findRecentlyOpenedShows(shows, 2);
  assert.deepEqual(result.map(s => s.showId), [], 'an off-off-broadway show must not enter the Broadway broadcast set');
});

test('findRecentlyOpenedShows: still includes true Broadway shows (allowlist did not break the golden path)', () => {
  const today = new Date().toISOString().slice(0, 10);
  const shows = [
    { showId: 'bway-show', status: 'open', openingDate: today, category: 'broadway', type: 'play' },
  ];
  const result = findRecentlyOpenedShows(shows, 2);
  assert.deepEqual(result.map(s => s.showId), ['bway-show']);
});

test('findRecentlyOpenedShows: still excludes off-broadway and regional (pre-existing behavior preserved)', () => {
  const today = new Date().toISOString().slice(0, 10);
  const shows = [
    { showId: 'ob-show', status: 'open', openingDate: today, category: 'off-broadway', type: 'play' },
    { showId: 'regional-show', status: 'open', openingDate: today, category: 'regional', type: 'play' },
  ];
  const result = findRecentlyOpenedShows(shows, 2);
  assert.deepEqual(result.map(s => s.showId), []);
});

test('filterShowsWithConsensus: coalesced batch — drops only the show missing consensus, sends the rest, does NOT exit', () => {
  const ready = { showId: 'giant-2026', showTitle: 'Giant', consensusText: 'Critics are raving.' };
  const notReady = { showId: 'other-2026', showTitle: 'Other Show', consensusText: null };
  const calls = withStubbedExit(() => {
    const result = filterShowsWithConsensus([ready, notReady]);
    assert.deepEqual(result, [ready], 'expected the ready show to survive and the straggler to be dropped');
  });
  assert.deepEqual(calls.exitCodes, [], 'a ready show in the batch must still send even if another show is not ready');
  assert.ok(calls.errors.some(msg => msg.includes('Other Show')), 'expected the dropped show to be named');
});

// ---------------------------------------------------------------------------
// BRO-6634: every change to the displayed score or the review count reaches
// the owner (new [PREVIEW], rebuilt draft), and an unsent draft gets reminders.
// ---------------------------------------------------------------------------
const refresh = require('./lib/broadcast-refresh.js');
const { checkPreviewDedup, hasRecentPreviewForShow } = require('./lib/preview-dedup.js');
const { buildReminder } = require('./remind-unsent-broadcast-draft.js');

const H = 3_600_000;
const T0 = Date.parse('2026-10-30T02:00:00Z');
const AFGM = 'a-few-good-men-2026';
const n = (score, reviewCount) => ({ score, reviewCount });

function previewEntry(at, shows) {
  return { sentAt: new Date(at).toISOString(), reviewCount: Object.values(shows).reduce((a, s) => a + s.reviewCount, 0), shows };
}

test('BRO-6634 numbersFromEmailRows rounds the score the way the email shows it', () => {
  assert.deepEqual(refresh.numbersFromEmailRows([{ showId: AFGM, score: 59.6, reviewCount: 21 }]), { [AFGM]: n(60, 21) });
  assert.deepEqual(refresh.numbersFromEmailRows([{ showId: AFGM, score: null, reviewCount: 3 }]), { [AFGM]: n(null, 3) });
});

test('BRO-6634 preview dedup: a 59 to 60 move resends, unchanged numbers skip', () => {
  const key = `broadway:${AFGM}`;
  const sent = { shows: { [`preview:${key}:2026-10-30`]: previewEntry(T0, { [AFGM]: n(59, 21) }) } };
  const later = T0 + 2 * H;
  assert.equal(checkPreviewDedup(sent, key, { total: 21, shows: { [AFGM]: n(60, 21) } }, later).action, 'resend');
  assert.equal(checkPreviewDedup(sent, key, { total: 22, shows: { [AFGM]: n(59, 22) } }, later).action, 'resend');
  assert.equal(checkPreviewDedup(sent, key, { total: 21, shows: { [AFGM]: n(59, 21) } }, later).action, 'skip');
});

test('BRO-6634 hasRecentPreviewForShow lets changed numbers through and blocks unchanged ones', () => {
  const sent = { shows: { [`preview:broadway:${AFGM}:2026-10-30`]: previewEntry(T0, { [AFGM]: n(59, 21) }) } };
  const later = T0 + H;
  assert.equal(hasRecentPreviewForShow(sent, AFGM, 24 * H, later, n(59, 21)), true);
  assert.equal(hasRecentPreviewForShow(sent, AFGM, 24 * H, later, n(60, 21)), false);
  assert.equal(hasRecentPreviewForShow(sent, AFGM, 24 * H, later, n(59, 22)), false);
  // No numbers passed: old behaviour, any recent preview blocks.
  assert.equal(hasRecentPreviewForShow(sent, AFGM, 24 * H, later), true);
  // Exact id match: a show whose id is a prefix of another is not covered.
  assert.equal(hasRecentPreviewForShow(sent, 'a-few-good-men', 24 * H, later, n(59, 21)), false);
});

function unsentDraft(extra = {}) {
  return {
    completed: true, draftId: 'draft_afgm', draftStatus: 'draft', sentAt: null,
    draftCreatedAt: new Date(T0).toISOString(), draftNumbers: { [AFGM]: n(59, 21) }, ...extra,
  };
}
function trackerWith(record) {
  const key = `broadway:${AFGM}`;
  return { [key]: record, [AFGM]: { ...record, broadcastKey: key } };
}

test('BRO-6634 draftsNeedingRefresh: rebuild only when the draft numbers moved', () => {
  const shows = trackerWith(unsentDraft());
  assert.deepEqual(refresh.draftsNeedingRefresh(shows, () => n(59, 21)), []);
  const moved = refresh.draftsNeedingRefresh(shows, () => n(60, 21));
  assert.equal(moved.length, 1);
  assert.equal(moved[0].broadcastKey, `broadway:${AFGM}`);
  assert.deepEqual(moved[0].ids, [AFGM]);
  assert.deepEqual(moved[0].now, { [AFGM]: n(60, 21) });
  // Sent, discarded or no longer a draft: never rebuilt.
  for (const extra of [{ sentAt: '2026-10-30T05:00:00Z' }, { discardedAt: '2026-10-30T05:00:00Z' }, { draftStatus: 'sent' }]) {
    assert.deepEqual(refresh.draftsNeedingRefresh(trackerWith(unsentDraft(extra)), () => n(60, 21)), []);
  }
  // Outside the ready set: left alone.
  assert.deepEqual(refresh.draftsNeedingRefresh(shows, () => n(60, 21), ['other-show']), []);
  // Missing live numbers: left alone rather than rebuilt with blanks.
  assert.deepEqual(refresh.draftsNeedingRefresh(shows, () => null), []);
});

test('BRO-6634 draftsNeedingRefresh: a pre-BRO-6634 draft falls back to its last preview', () => {
  const rec = unsentDraft();
  delete rec.draftNumbers;
  const shows = { ...trackerWith(rec), [`preview:broadway:${AFGM}:2026-10-30`]: previewEntry(T0, { [AFGM]: n(59, 21) }) };
  assert.deepEqual(refresh.draftsNeedingRefresh(shows, () => n(59, 21)), []);
  assert.equal(refresh.draftsNeedingRefresh(shows, () => n(60, 22)).length, 1);
});

test('BRO-6634 remindersDue: every 6h while unsent, at most 3', () => {
  let shows = trackerWith(unsentDraft());
  assert.equal(refresh.remindersDue(shows, T0 + 5 * H).length, 0);
  assert.equal(refresh.remindersDue(shows, T0 + 6 * H).length, 1);
  refresh.stampReminder(shows, `broadway:${AFGM}`, new Date(T0 + 6 * H).toISOString());
  assert.equal(shows[AFGM].draftReminderCount, 1, 'mirror stamped too');
  assert.equal(refresh.remindersDue(shows, T0 + 11 * H).length, 0);
  assert.equal(refresh.remindersDue(shows, T0 + 12 * H).length, 1);
  refresh.stampReminder(shows, `broadway:${AFGM}`, new Date(T0 + 12 * H).toISOString());
  refresh.stampReminder(shows, `broadway:${AFGM}`, new Date(T0 + 18 * H).toISOString());
  assert.equal(shows[`broadway:${AFGM}`].draftReminderCount, 3);
  assert.equal(refresh.remindersDue(shows, T0 + 48 * H).length, 0, 'capped at 3');
  // Sent draft: no reminder.
  shows = trackerWith(unsentDraft({ sentAt: '2026-10-30T03:00:00Z' }));
  assert.equal(refresh.remindersDue(shows, T0 + 7 * H).length, 0);
});

test('BRO-6634 buildReminder links the draft and shows the current numbers', () => {
  const [entry] = refresh.remindersDue(trackerWith(unsentDraft()), T0 + 7 * H);
  const { subject, html } = buildReminder(entry, { [AFGM]: 'A Few Good Men' }, { [AFGM]: n(60, 22) }, 1);
  assert.match(subject, /^\[Reminder 1 of 3\] Broadway .*A Few Good Men/);
  assert.match(html, /resend\.com\/broadcasts\/draft_afgm/);
  assert.match(html, /60\/100, 22 reviews/);
  assert.doesNotMatch(html, /\/send/);
});

test('BRO-6634 recordDraftCompletion stamps the numbers the draft carries', () => {
  withFakeOrigin(() => {
    const sentData = { shows: {} };
    recordDraftCompletion(sentData, `broadway:${AFGM}`, [{ showId: AFGM, score: 59.4, reviewCount: 21 }], {
      draftId: 'draft_n', draftUrl: 'https://resend.com/broadcasts/draft_n', method: 'resend-draft', reviewCount: 21,
    });
    assert.deepEqual(sentData.shows[`broadway:${AFGM}`].draftNumbers, { [AFGM]: n(59, 21) });
    assert.deepEqual(sentData.shows[AFGM].draftNumbers, { [AFGM]: n(59, 21) });
  });
});

test('BRO-6634 unsentDraftUpdatePlan: update only an unsent draft whose numbers moved', () => {
  const key = `broadway:${AFGM}`;
  const shows = trackerWith(unsentDraft());
  const plan = refresh.unsentDraftUpdatePlan(shows, key, { [AFGM]: n(60, 21) });
  assert.equal(plan.action, 'update');
  assert.deepEqual(plan.was, { [AFGM]: n(59, 21) });
  assert.equal(plan.record.draftId, 'draft_afgm');
  assert.equal(refresh.unsentDraftUpdatePlan(shows, key, { [AFGM]: n(59, 21) }).action, 'skip', 'unchanged numbers');
  assert.equal(refresh.unsentDraftUpdatePlan(shows, 'broadway:other', { other: n(60, 21) }).action, 'skip', 'no draft recorded');
  for (const extra of [{ sentAt: '2026-10-30T05:00:00Z' }, { discardedAt: '2026-10-30T05:00:00Z' }, { draftStatus: 'sent' }]) {
    assert.equal(refresh.unsentDraftUpdatePlan(trackerWith(unsentDraft(extra)), key, { [AFGM]: n(60, 21) }).action, 'skip');
  }
});

test('BRO-6634 stampDraftUpdate keeps the reminder clock and stamps record + mirror', () => {
  const key = `broadway:${AFGM}`;
  const shows = trackerWith(unsentDraft({ draftReminderCount: 1, draftReminderAt: '2026-10-30T08:00:00Z' }));
  shows['other-show'] = { completed: true, draftId: 'draft_other', broadcastKey: 'broadway:other-show' };
  refresh.stampDraftUpdate(shows, key, { [AFGM]: n(60, 22) }, '2026-10-30T09:00:00Z', 22);
  for (const k of [key, AFGM]) {
    assert.deepEqual(shows[k].draftNumbers, { [AFGM]: n(60, 22) });
    assert.equal(shows[k].draftUpdatedAt, '2026-10-30T09:00:00Z');
    assert.equal(shows[k].reviewCount, 22);
    assert.equal(shows[k].draftCreatedAt, new Date(T0).toISOString(), 'reminder clock kept');
    assert.equal(shows[k].draftReminderCount, 1);
  }
  assert.equal(shows['other-show'].draftNumbers, undefined, 'other drafts untouched');
  // The stamped numbers now match, so a second run is a no-op.
  assert.equal(refresh.unsentDraftUpdatePlan(shows, key, { [AFGM]: n(60, 22) }).action, 'skip');
});

test('BRO-6634 owner draft notice shows old and new numbers and never asks for approval', () => {
  const html = mod.ownerDraftNoticeHtml({
    showsForEmail: [{ showId: AFGM, showTitle: 'A Few Good Men', score: 60.2, reviewCount: 22 }],
    marketDisplay: 'Broadway', subject: 'Reviews are in', draftUrl: 'https://resend.com/broadcasts/draft_afgm',
    intro: 'The draft was updated with new numbers.', was: { [AFGM]: n(59, 21) },
  });
  assert.match(html, /59\/100, 21 reviews → 60\/100, 22 reviews/);
  assert.match(html, /resend\.com\/broadcasts\/draft_afgm/);
  assert.doesNotMatch(html, /approv|\/send\b/i);
});

test('BRO-6634 a legacy draft with no stored numbers refreshes on a review-count move', () => {
  const key = `broadway:${AFGM}`;
  const rec = unsentDraft({ reviewCount: 23 });
  delete rec.draftNumbers;
  const shows = trackerWith(rec);
  assert.deepEqual(refresh.draftsNeedingRefresh(shows, () => n(60, 23)), []);
  assert.equal(refresh.draftsNeedingRefresh(shows, () => n(60, 24)).length, 1);
  assert.equal(refresh.unsentDraftUpdatePlan(shows, key, { [AFGM]: n(60, 23) }).action, 'skip');
  const plan = refresh.unsentDraftUpdatePlan(shows, key, { [AFGM]: n(60, 24) });
  assert.equal(plan.action, 'update');
  assert.equal(plan.was, null);
  // No count on the record either: nothing to compare, left alone.
  delete rec.reviewCount;
  assert.deepEqual(refresh.draftsNeedingRefresh(trackerWith(rec), () => n(60, 24)), []);
});

test('BRO-6634 remindersDue: an update email restarts the gap; age text uses draft age', () => {
  const H = 3_600_000;
  const T0 = Date.parse('2026-10-30T00:00:00Z');
  const rec = { completed: true, draftId: 'd1', draftStatus: 'draft', sentAt: null, draftCreatedAt: new Date(T0).toISOString(), draftUpdatedAt: new Date(T0 + 5 * H).toISOString() };
  const shows = { 'broadway:x': rec };
  assert.equal(refresh.remindersDue(shows, T0 + 7 * H).length, 0, 'updated 2h ago: no reminder yet');
  const [e] = refresh.remindersDue(shows, T0 + 11 * H);
  assert.ok(e);
  assert.equal(Math.round(e.draftAgeHours), 11);
});

// BRO-6623: an asked-for --send-to preview without RESEND_API_KEY used to print "skipping draft creation"
// and exit 0 unsent. The key check runs before any data load, lock, tracker sync or Resend call.
function runWithoutKey(args) {
  const env = { ...process.env }; delete env.RESEND_API_KEY;
  return spawnSync(process.execPath, [path.join(import.meta.dirname, 'send-opening-night-broadcast.js'), ...args], { env, encoding: 'utf8' });
}
test('--send-to without RESEND_API_KEY exits 1 and says the preview was NOT sent (also for an empty --send-to=)', () => {
  for (const arg of ['--send-to=nobody@example.invalid', '--send-to=']) {
    const r = runWithoutKey([arg]);
    assert.equal(r.status, 1, `${arg}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /NOT sent/);
    assert.doesNotMatch(r.stdout + r.stderr, /^Preview sent to/m);
  }
});
test('the draft path without RESEND_API_KEY still skips quietly with exit 0', () => {
  const r = runWithoutKey([]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /skipping draft creation/);
});

test('BRO-9388 owner draft-update subjects differ when the numbers differ (no identical repeats)', () => {
  const rows = [{ showId: AFGM, showTitle: 'Made Up Show', score: 60.2, reviewCount: 22 }];
  const a = refresh.draftUpdateSubject('Broadway', rows, { [AFGM]: n(60, 22) });
  const b = refresh.draftUpdateSubject('Broadway', rows, { [AFGM]: n(61, 23) });
  assert.notEqual(a, b);
  assert.match(a, /Made Up Show \(now 60\/100, 22 reviews\)/);
  assert.doesNotMatch(a, /with new numbers/);
});

test('BRO-9388 each unsent-draft reminder for one draft has its own subject', () => {
  const { buildReminder } = require('./remind-unsent-broadcast-draft.js');
  const entry = { ids: ['made-up-show'], market: 'broadway', record: { draftId: 'draft_x' }, draftAgeHours: 7 };
  const titles = { 'made-up-show': 'Made Up Show' };
  const numbers = { 'made-up-show': { score: 70, reviewCount: 12 } };
  const subjects = [1, 2, 3].map(k => buildReminder(entry, titles, numbers, k).subject);
  assert.equal(new Set(subjects).size, 3);
});
