import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { guardProcessExit } from '../helpers/process-exit-guard.mjs';

const require = createRequire(import.meta.url);
const { checkHiddenOwnerQuestion } = require('../../scripts/lib/report-owner-question-guard.js');

// cmdReport tests stub process.exit; keep a stray exit or exitCode from failing the whole file.
afterEach(() => { process.exitCode = 0; });
guardProcessExit();

const BLOCK = 'DECISION NEEDED: Add the Liberation tour to the site?\nWhy this is your call: public listing.\nOption A - add: more coverage / unconfirmed\nOption B - wait: safe / later\nMy recommendation: B because Wikipedia does not confirm it.\nDefault: wait.';

test('paused report naming an owner decision with no block is hidden', () => {
  for (const summary of ['Paused: owner decision needed on the tour.', 'Waiting on the owner to pick.', 'This needs the owner.']) {
    const r = checkHiddenOwnerQuestion({ status: 'paused', summary });
    assert.equal(r.hidden, true, summary);
    assert.match(r.reason, /DECISION NEEDED:/);
  }
});

test('the same report with a real block passes', () => {
  assert.equal(checkHiddenOwnerQuestion({ status: 'paused', summary: `Owner decision needed.\n${BLOCK}` }).hidden, false);
});

test('a block already on the card satisfies the guard', () => {
  assert.equal(checkHiddenOwnerQuestion({ status: 'blocked', summary: 'Still waiting on the owner.', description: BLOCK }).hidden, false);
});

test('placeholder or settled blocks do not count', () => {
  assert.equal(checkHiddenOwnerQuestion({ status: 'paused', summary: 'Owner decision needed.\nDECISION NEEDED: <what, one sentence, plain English>' }).hidden, true);
  assert.equal(checkHiddenOwnerQuestion({ status: 'paused', summary: 'Owner decision needed.\nDECISION NEEDED: none' }).hidden, true);
});

test('negated mentions, unrelated reports and done reports are not blocked', () => {
  assert.equal(checkHiddenOwnerQuestion({ status: 'paused', summary: 'This is not an owner decision, a worker can take it.' }).hidden, false);
  assert.equal(checkHiddenOwnerQuestion({ status: 'paused', summary: 'Paused: CI queue is deep.' }).hidden, false);
  assert.equal(checkHiddenOwnerQuestion({ status: 'done', summary: 'Needs the owner to look at the page later.' }).hidden, false);
  assert.equal(checkHiddenOwnerQuestion({}).hidden, false);
});

test('lowercase prose "owner decision needed: ..." is not a block (the real BRO-6128 and BRO-5447 reports)', () => {
  const r128 = 'Owner decision needed: add the Liberation national tour as a tracked tour of liberation-2025? Wikipedia does not confirm the launch.';
  const r5447 = 'Not fixable without an owner call. QUESTION FOR OWNER: discard or send late? Recommendation: discard.';
  assert.equal(checkHiddenOwnerQuestion({ status: 'paused', summary: r128 }).hidden, true);
  assert.equal(checkHiddenOwnerQuestion({ status: 'paused', summary: r5447 }).hidden, true);
  assert.equal(checkHiddenOwnerQuestion({ status: 'paused', summary: r128 + '\n' + BLOCK }).hidden, false);
});

test('verification text is checked too', () => {
  assert.equal(checkHiddenOwnerQuestion({ status: 'in-review', summary: 'ok', verification: 'needs the owner approval' }).hidden, true);
});

test('cmdReport refuses (exit 6) before posting a comment', async () => {
  process.env.LINEAR_API_KEY = 'test-key';
  const linear = require('../../scripts/lib/linear-client.js');
  const calls = [];
  const orig = { getIssue: linear.getIssue, createComment: linear.createComment };
  linear.getIssue = async () => ({ id: 'x', identifier: 'BRO-1', description: '', state: { name: 'In Progress' } });
  linear.createComment = async () => { calls.push('comment'); };
  const origExit = process.exit;
  process.exit = (c) => { throw new Error(`exit:${c}`); };
  const origErr = console.error; console.error = () => {};
  try {
    const { cmdReport } = require('../../scripts/linear-session.js');
    await assert.rejects(cmdReport({ issue: 'BRO-1', status: 'paused', summary: 'Owner decision needed.' }), /exit:6/);
    assert.deepEqual(calls, []);
  } finally {
    process.exit = origExit; console.error = origErr; Object.assign(linear, orig);
  }
});

test('kill switch OWNER_QUESTION_GUARD_DISABLED=1 disables the guard', () => {
  process.env.OWNER_QUESTION_GUARD_DISABLED = '1';
  try {
    assert.equal(checkHiddenOwnerQuestion({ status: 'paused', summary: 'Owner decision needed.' }).hidden, false);
  } finally { delete process.env.OWNER_QUESTION_GUARD_DISABLED; }
});

test('fenced examples and denials do not trip the guard; watchdog path skips it', async () => {
  const { checkHiddenOwnerQuestion } = await import('../../scripts/lib/report-owner-question-guard.js');
  const fenced = 'Added the guard.\n```\nDECISION NEEDED: x\n```\nOwner must decide which way.';
  assert.equal(checkHiddenOwnerQuestion({ status: 'paused', summary: fenced }).hidden, true);
  assert.equal(checkHiddenOwnerQuestion({ status: 'paused', summary: 'There is no question for the owner here.' }).hidden, false);
  assert.equal(checkHiddenOwnerQuestion({ status: 'paused', summary: 'Needs Thomas to decide the venue.' }).hidden, true);
});

test('denial in one sentence does not hide an ask in the next; "until Thomas decides" is caught', () => {
  assert.equal(checkHiddenOwnerQuestion({ status: 'paused', summary: 'No owner decision needed yet. The owner must decide the venue next week.' }).hidden, true);
  assert.equal(checkHiddenOwnerQuestion({ status: 'blocked', summary: 'Blocked until Thomas decides.' }).hidden, true);
});

test('cmdReport with skipOwnerQuestionGuard posts the comment instead of exiting (watchdog path)', async () => {
  process.env.LINEAR_API_KEY = 'test-key';
  const linear = require('../../scripts/lib/linear-client.js');
  const calls = [];
  const orig = { getIssue: linear.getIssue, createComment: linear.createComment, getTeam: linear.getTeam };
  linear.getTeam = async () => ({ states: [] });
  linear.getIssue = async () => ({ id: 'x', identifier: 'BRO-1', description: '', state: { name: 'In Progress' } });
  linear.createComment = async () => { calls.push('comment'); return { id: 'c' }; };
  const origExit = process.exit;
  process.exit = (c) => { throw new Error(`exit:${c}`); };
  const origLog = console.log; console.log = () => {};
  try {
    const { cmdReport } = require('../../scripts/linear-session.js');
    await cmdReport({ issue: 'BRO-1', status: 'blocked', summary: 'Owner must decide the venue.' }, { skipOwnerQuestionGuard: true });
    assert.deepEqual(calls, ['comment']);
  } finally {
    process.exit = origExit; console.log = origLog; Object.assign(linear, orig);
  }
});

// BRO-8199: the real BRO-5123 pause report: a one-line block of code names, no options, no why.
const UNCLEAR_REPORT = "DECISION NEEDED (owner judgment, already stated 2026-11-20): no citable source exists for the 3 star deals (re-confirmed by Codex 2026-11-20), and the BRO-4989 checker ruling is still not posted. Keep Music Man, Hell's Kitchen, Gypsy held as star-deal-unknown at the sourcedStarDeals switch, or reclassify Hell's Kitchen as not star-driven. Recommendation: keep held.";

test('BRO-8199: a one-line DECISION NEEDED full of code names is refused with the template', () => {
  const r = checkHiddenOwnerQuestion({ status: 'paused', summary: UNCLEAR_REPORT });
  assert.equal(r.hidden, true);
  assert.equal(r.unclear, true);
  assert.match(r.reason, /camelCase/);
  assert.match(r.reason, /In plain words:/);
  assert.match(r.reason, /Option A/);
});

test('BRO-8199: an unclear block already on the card is refused too, so the next report rewrites it', () => {
  const r = checkHiddenOwnerQuestion({ status: 'paused', summary: 'Still waiting on the owner.', description: UNCLEAR_REPORT });
  assert.equal(r.hidden, true);
  assert.equal(r.unclear, true);
});

test('BRO-8199: a clear report replaces an unclear promoted block on the card', () => {
  const { promotedDecisionDescription, PROMOTED_MARKER } = require('../../scripts/lib/report-owner-question-guard.js');
  const desc = `${UNCLEAR_REPORT}\n\n${PROMOTED_MARKER}\n\nOriginal card body.`;
  const out = promotedDecisionDescription({ status: 'paused', summary: BLOCK, description: desc });
  assert.ok(out, 'rewritten');
  assert.match(out, /^DECISION NEEDED: Add the Liberation tour/);
  assert.doesNotMatch(out, /sourcedStarDeals/);
  assert.match(out, /Original card body\.$/);
  // A clear promoted block is left alone.
  assert.equal(promotedDecisionDescription({ status: 'paused', summary: BLOCK, description: `${BLOCK}\n\n${PROMOTED_MARKER}\n\nx` }), null);
});

test('BRO-8199 review: a clear report cannot hide an unclear hand-written block on the card', () => {
  const desc = 'Card body.\n\nDECISION NEEDED: Should sourcedStarDeals go live per the Codex checker ruling?';
  const r = checkHiddenOwnerQuestion({ status: 'paused', summary: BLOCK, description: desc });
  assert.equal(r.hidden, true);
  assert.match(r.reason, /card's own DECISION NEEDED/);
});

test('cmdReport rejects placeholder pauses before reading or writing Linear', async () => {
  const linear = require('../../scripts/lib/linear-client');
  const { cmdReport } = require('../../scripts/linear-session.js');
  const getIssue = linear.getIssue;
  let reads = 0;
  linear.getIssue = async () => { reads++; throw new Error('unexpected Linear read'); };
  try {
    for (const status of ['paused', 'blocked']) {
      await assert.rejects(cmdReport({ issue: 'BRO-9511', status, summary: 'x' }), /summary.*blocker/i);
    }
    assert.equal(reads, 0);
  } finally {
    linear.getIssue = getIssue;
  }
});
