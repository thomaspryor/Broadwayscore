// BRO-8925: one owner-question list for every surface, and the owner's rows hold only owner work.
// Each block below fails with its fix reverted (see the card's Outcome for the red-then-green runs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

const notify = require('../../scripts/lib/owner-decision-notify.js');
const bc = require('../../scripts/lib/board-categories.js');
const { buildRows } = require('../../scripts/call-sheet-rows.js');
const link = require('../../src/lib/owner-decision-link.js');
const dead = require('../../scripts/lib/dead-end-card-handler.js');
const mac = require('../../scripts/lib/mac-only-marker.js');
const reply = require('../../scripts/lib/decision-reply.js');

const NOW = new Date('2026-12-07T12:00:00Z');
const SECRET = 'test-secret-bro-8925';
const VERIFY = '## Acceptance criteria\nVERIFY: node --test scripts/lib/foo.test.mjs';
const full = (q) => `DECISION NEEDED: ${q}\nWhy this is your call: it is a taste call.\nOption A - Yes: it changes / nothing breaks.\nOption B - No: nothing changes / the work waits.\nMy recommendation: A because it is cheap.\nDefault: nothing changes.`;

let seq = 9000;
function card(desc, { comments = [], labels = [], ...over } = {}) {
  seq++;
  return {
    identifier: `BRO-${seq}`, title: `Card ${seq}`, priority: 3, url: `https://linear.app/x/BRO-${seq}`,
    createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
    state: { name: 'Todo', type: 'unstarted' }, labels: { nodes: labels.map((name) => ({ name })) },
    comments: { nodes: comments.map((body, i) => ({ id: `c${seq}-${i}`, body, createdAt: `2026-11-0${2 + i}T00:00:00Z` })) },
    description: `${VERIFY}\n${desc}`, ...over,
  };
}
function answeredComment(issue) {
  const d = notify.findOwnerDecisions([issue])[0];
  const ref = link.decisionRef(SECRET, d.identifier, link.questionHash(d.question || d.title));
  return `Owner decision recorded.\n\n${link.answerMarker(ref)}`;
}

function fixture() {
  const open = card(full('Ship the new homepage or keep the old one?'));
  const cleared = card(full('Keep the weekly port routine?'), { comments: ['OWNER-CLEARED: Claude can decide this under docs/owner-escalation.md; it is not an owner call.'] });
  const answered = card(full('Turn on the new review alerts?'));
  answered.comments.nodes.push({ id: 'ans', body: answeredComment(answered), createdAt: '2026-11-05T00:00:00Z' });
  const unclear = card('DECISION NEEDED: Ship the new homepage or keep the old one?');
  const notOwner = card('PARKED: waiting for upstream fix');
  return { open, cleared, answered, unclear, notOwner, all: [open, cleared, answered, unclear, notOwner] };
}

test('Call Sheet rows, board waiting-owner row and the askable list are the same set', () => {
  const f = fixture();
  const sheet = buildRows(f.all, { secret: SECRET, now: NOW.getTime() }).map((r) => r.card).sort();
  const board = bc.categorizeBoard(f.all, { now: NOW, secret: SECRET }).cards
    .filter((c) => c.category === 'waiting-owner').map((c) => c.identifier).sort();
  const askable = notify.askableOwnerDecisions(f.all, { secret: SECRET, now: NOW }).map((d) => d.identifier).sort();
  assert.deepEqual(sheet, [f.open.identifier]);
  assert.deepEqual(board, sheet);
  assert.deepEqual(askable, sheet);
});

test('the Call Sheet never lists a card carrying a no-owner-call marker (OWNER-CLEARED)', () => {
  const f = fixture();
  const ids = buildRows(f.all, { secret: SECRET, now: NOW.getTime() }).map((r) => r.card);
  assert.ok(!ids.includes(f.cleared.identifier));
  // Same for "not an owner decision", the other line commentClearsOwnerGate reads.
  const neg = card(full('Pick the new chart colours?'), { comments: ['Not an owner decision: the design system already decides this.'] });
  assert.deepEqual(buildRows([neg], { secret: SECRET, now: NOW.getTime() }), []);
});

test('emails and digest use the same open list: cleared and answered cards are gone, unclear stays flagged', () => {
  const f = fixture();
  const open = notify.openOwnerDecisions(f.all, { secret: SECRET, now: NOW });
  const ids = open.map((d) => d.identifier).sort();
  assert.deepEqual(ids, [f.open.identifier, f.unclear.identifier].sort());
  assert.ok(open.find((d) => d.identifier === f.unclear.identifier).unclear);
  assert.equal(open.find((d) => d.identifier === f.open.identifier).unclear, null);
  const digest = notify.buildDecisionsSection(f.all, { now: NOW, secret: SECRET });
  assert.deepEqual(digest.items.map((i) => i.identifier).sort(), ids);
  assert.equal(notify.ownerDecisionClosedReason(f.cleared, notify.findOwnerDecisions([f.cleared])[0], { secret: SECRET }), 'owner-cleared');
  assert.equal(notify.ownerDecisionClosedReason(f.answered, notify.findOwnerDecisions([f.answered])[0], { secret: SECRET }), 'answered');
});

test('the per-card emailer and the digest read the shared list, not findOwnerDecisions alone', () => {
  const emailer = fs.readFileSync(path.join(ROOT, 'scripts/send-owner-decision-emails.js'), 'utf8');
  assert.match(emailer, /openOwnerDecisions\(issues/);
  assert.doesNotMatch(emailer, /findOwnerDecisions\(issues\)/);
});

test('the retired daily notifier sends nothing and the digest no longer imports it', () => {
  const digest = fs.readFileSync(path.join(ROOT, 'scripts/send-morning-digest.js'), 'utf8');
  assert.doesNotMatch(digest, /require\(['"]\.\/notify-owner-decisions/);
  const retired = fs.readFileSync(path.join(ROOT, 'scripts/notify-owner-decisions.js'), 'utf8');
  assert.doesNotMatch(retired, /routeAlert|sendEmailAlert/);
  assert.equal(require('../../scripts/notify-owner-decisions.js').main(), 0);
  const pw = fs.readFileSync(path.join(ROOT, 'scripts/lib/page-worthy-alerts.js'), 'utf8');
  assert.doesNotMatch(pw, /notify-owner-decisions\.js \(CI, daily\)/);
});

test('owner-facing question text: internal ref tags stripped, cut at a word boundary', () => {
  const q = notify.extractDecisionQuestion('DECISION NEEDED: Keep the old cookie (ref a17f0a18...) or renew it?');
  assert.equal(q, 'Keep the old cookie or renew it?');
  const long = `Do the copies of the score data that are kept on their devices look right? ${'More words here. '.repeat(20)}`;
  const cut = notify.extractDecisionQuestion(`DECISION NEEDED: ${long}`);
  assert.ok(cut.length <= 220, cut.length);
  assert.match(cut, /…$/);
  const lastWord = cut.slice(0, -1).split(/\s+/).pop();
  assert.ok(long.split(/\s+/).includes(lastWord), `cut mid-word: "${lastWord}"`);
});

test('Mac words are not an owner block: REAL_BLOCK_RE and the board row', () => {
  for (const r of ['needs the Mac Studio launchd agent', 'needs the iPhone simulator', 'Mac drain is stopped']) {
    assert.equal(bc.REAL_BLOCK_RE.test(r), false, r);
  }
  for (const r of ['needs an API key from the vendor', 'needs paid spend beyond budget', 'needs credentials for Gmail',
    'Owner decision: money tradeoff on Mac E2E testing vs Actions bill',
    'needs App Store Connect access (owner Mac) to upload new build',
    'earlier note: needs owner decision: Mail+ subscription (99p/mo) for cookie-auth scraping']) {
    assert.equal(bc.REAL_BLOCK_RE.test(r), true, r);
  }
  const macPark = card('PARKED: needs the Mac Studio (launchd job)');
  const cat = bc.categorizeBoard([macPark], { now: NOW, secret: SECRET }).cards[0];
  assert.notEqual(cat.category, 'parked-real-block');
});

test('a MAC-ONLY card sits in its own Mac row, never the owner row or a stuck row', () => {
  const backlog = card('MAC-ONLY: needs the Mac Studio (launchd job)', { state: { name: 'Backlog', type: 'backlog' } });
  const labelled = card('Fix the Mac hook.', { labels: ['mac-only'], state: { name: 'Todo', type: 'unstarted' } });
  const out = bc.categorizeBoard([backlog, labelled], { now: NOW, secret: SECRET }).cards;
  assert.deepEqual(out.map((c) => c.category), ['mac-lane', 'mac-lane']);
  const group = bc.GROUPS.find((g) => g.keys.includes('mac-lane'));
  assert.equal(group.key, 'parked');
});

test('the Mac row never hides a real owner block, an open question or a missing question', () => {
  const backlog = { state: { name: 'Backlog', type: 'backlog' } };
  const keyBlock = card('MAC-ONLY: needs the Mac Studio\nPARKED: needs an API key from the vendor', backlog);
  const asked = card(`MAC-ONLY: needs the Mac Studio\n${full('Renew the Mac cookie or drop the source?')}`, backlog);
  const gated = card('MAC-ONLY: needs the Mac Studio', { labels: ['mac-only', 'awaiting-owner'], state: { name: 'Todo', type: 'unstarted' } });
  const out = bc.categorizeBoard([keyBlock, asked, gated], { now: NOW, secret: SECRET }).cards.map((c) => c.category);
  assert.equal(out[0], 'parked-real-block');
  assert.equal(out[1], 'waiting-owner');
  assert.notEqual(out[2], 'mac-lane');
});

test('linear-brain --park refuses Mac-only reasons from sessions and points to --mac-only', () => {
  assert.equal(mac.macParkRefused({ park: 'needs the Mac Studio launchd agent', env: {} }), true);
  assert.equal(mac.macParkRefused({ park: 'needs an iPhone simulator run', env: {} }), true);
  assert.equal(mac.macParkRefused({ park: 'needs the Mac keychain password', env: {} }), false);
  assert.equal(mac.macParkRefused({ park: 'needs an API key', env: {} }), false);
  assert.equal(mac.macParkRefused({ park: 'needs the Mac', source: 'workflow:x', env: {} }), false);
  assert.equal(mac.macParkRefused({ park: 'needs the Mac', env: { GITHUB_WORKFLOW: 'x' } }), false);
  // An owner-account block that mentions the Mac still parks, and the board reads it the same way (one list).
  for (const r of ['needs App Store Connect access (owner Mac) to upload', 'Mac Studio Apple ID sign-in', 'Mail+ subscription on the Mac']) {
    assert.equal(mac.macParkRefused({ park: r, env: {} }), false, r);
    assert.equal(bc.REAL_BLOCK_RE.test(r), true, r);
  }
  assert.equal(bc.REAL_BLOCK_RE, mac.REAL_BLOCK_RE);
  assert.match(mac.MAC_PARK_REFUSAL, /--mac-only/);
  const src = fs.readFileSync(path.join(ROOT, 'scripts/linear-brain.js'), 'utf8');
  assert.match(src, /macParkRefused\(/);
});

test('dead-end handler: Mac pauses get a MAC-ONLY line, credentials stay a park', () => {
  assert.equal(dead.classifyBlocker('Paused: this only exists on the Mac (launchd).'), 'mac');
  assert.equal(dead.classifyBlocker('Paused: the cloud session has no scraper credentials.'), 'cloud-cannot');
  const line = dead.parkLine('mac');
  assert.ok(mac.hasMacOnlyLine(line), line);
  assert.doesNotMatch(line, /^PARKED/);
  assert.ok(dead.hasParkMarker(line));
  assert.doesNotMatch(dead.PARK_TEXT['cloud-cannot'], /\bmac\b/i);
  // The credential park still reads as an owner block on the board.
  assert.equal(bc.REAL_BLOCK_RE.test(dead.PARK_TEXT['cloud-cannot']), true);
});

test('answering a decision unparks every owner park text the fleet writes', () => {
  const exact = [
    dead.PARK_TEXT.decision,
    dead.PARK_TEXT['paid-spend'],
    'waiting for owner OK on spend',
    'needs owner decision',
  ];
  for (const t of exact) assert.ok(reply.OWNER_PARK_REASON_RE.test(t), t);
  const desc = `PARKED: ${dead.PARK_MARKER} ${dead.PARK_TEXT.decision} Comment on the card to reopen it.\n\n${full('Keep the weekly job?')}`;
  const out = reply.rewriteDescription(desc, { key: 'A', name: 'Yes', upside: 'it changes', date: '2026-12-07', tag: 'decision-reply' });
  assert.doesNotMatch(out, /^\s*PARKED\s*:/m);
  assert.match(out, /^UNPARKED \(decision-reply 2026-12-07\)/m);
  // A non-owner park is left alone.
  assert.equal(reply.OWNER_PARK_REASON_RE.test('waiting for upstream fix'), false);
});
