// BRO-9739: the owner tapped "Yes, ship it" on a visual go-live card, then asked "Can I send the email yet?". The gate read
// only that last message and blocked the push. A pure status question is neither a yes nor a no.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { walkTranscript, queryApprovalOf, queryApprovalOfJudged } from './transcript-scan.mjs';
import { isStatusQuestionOnly } from './owner-reply-classifier.mjs';

const H = 'abcdef1234567890';
const AFTER = { after: '2026-12-22T15:00:00Z' };
const T = (m) => `2026-12-22T15:${String(m).padStart(2, '0')}:00Z`;
const QUESTION = 'Can I send the email yet?';
const VISUAL_Q = 'Do the new screenshots look right to put live?';

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const wake = (body) => `<wake reason="mention">\n<message trigger="true" from="human" trust="principal" id="m">${body}</message>\n</wake>`;
const owner = (body, ts) => ({ type: 'user', timestamp: ts, uuid: `u${ts}`, origin: { kind: 'human' }, projectsUserTurn: true, message: { role: 'user', content: wake(body) } });
const pick = (label, ts, q = VISUAL_Q) => owner(`Chose &#34;${label}&#34; on the decision card asking &#34;${q}&#34;`, ts);
const tool = (name, ts) => ({ type: 'assistant', timestamp: ts, message: { id: `a${ts}`, content: [{ type: 'tool_use', id: `t${ts}`, name, input: { question: 'x' } }] } });
function events(...records) {
  const dir = mkdtempSync(join(tmpdir(), 'card-question-'));
  dirs.push(dir);
  const p = join(dir, 't.jsonl');
  writeFileSync(p, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return walkTranscript(p);
}
const approved = (...records) => queryApprovalOf(events(...records), H, AFTER).approved;

test('card yes then a pure question still approves (red before BRO-9739)', () => {
  const r = queryApprovalOf(events(pick('Yes, ship it', T(5)), owner(QUESTION, T(9))), H, AFTER);
  assert.equal(r.approved, true);
  assert.equal(r.lastUserText, 'Yes, ship it');
});

test('a typed yes then a pure question, and both in one message, approve too', () => {
  assert.equal(approved(owner('Yes, ship it', T(5)), owner('Is it live yet?', T(9))), true);
  assert.equal(approved(owner(`Yes, ship it\n${QUESTION}`, T(5))), true);
});

test('card yes then a negative does not approve, with or without a question around it', () => {
  assert.equal(approved(pick('Yes, ship it', T(5)), owner('no, hold on', T(9))), false);
  assert.equal(approved(pick('Yes, ship it', T(5)), owner('no, hold on', T(8)), owner(QUESTION, T(9))), false);
  assert.equal(approved(pick('Yes, ship it', T(5)), owner(QUESTION, T(8)), owner('no, hold on', T(9))), false);
  assert.equal(approved(pick('Change something first', T(5)), owner(QUESTION, T(9))), false);
});

test('an unrelated card never approves, even with a visual yes before it', () => {
  const unrelated = pick('Yes, ship it', T(6), 'Continue the data backfill tonight?');
  assert.equal(approved(unrelated, owner(QUESTION, T(9))), false);
  assert.equal(approved(pick('Yes, ship it', T(5)), unrelated, owner(QUESTION, T(9))), false);
});

test('a card yes older than the verdict does not approve, however fresh the question', () => {
  const r = queryApprovalOf(events(pick('Yes, ship it', '2026-12-22T14:00:00Z'), owner(QUESTION, T(9))), H, AFTER);
  assert.equal(r.approved, false);
  assert.equal(r.reason, 'owner reply is older than the verdict');
});

test('a question alone is not a yes, and a new ask after the yes ends the walk-back', () => {
  assert.equal(approved(owner(QUESTION, T(9))), false);
  assert.equal(approved(pick('Yes, ship it', T(5)), tool('mcp__hearthbot__request_decision', T(7)), owner(QUESTION, T(9))), false);
});

test('critiques, doubts and holds phrased as questions still block', () => {
  for (const q of ['Can we go back to the old one?', 'Is it supposed to look like that?', 'Should we ship this?', 'Can I see it on mobile?',
    'Why did you push it?', 'Why is it live?', 'Did I say you can push it?', 'Can we wait?', 'Is it done? I wanted the header bigger',
    'Did you fix the header?', 'Can you not ship it?', 'Can I send the email first?', 'Is it live - the font looks off?',
    'Is the page really ready?', 'Will you take it out?', 'Can we get it out?', 'Can we take this live site out?', 'Can we close this and push it next?', 'no?',
    // Built only from status words, yet each can be doubt, a hold or a permission question (review of the first version).
    'Does this have to go live now?', 'Is this ready?', 'Is this ready to go live?', 'Is this done?', 'Are you going to push this?',
    'Is that still going live?', 'Can we go live?', 'Can I push this now?', 'Did you already push this?', 'Did you push this already?',
    'Is it live already?', 'Are we done?', 'Can I send this to production?', 'Can I send it?', "Why isn't it live yet? The header is wrong"]) {
    assert.equal(approved(pick('Yes, ship it', T(5)), owner(q, T(9))), false, q);
  }
});

test('status questions are recognised, and none of them is a yes on its own', () => {
  for (const q of [QUESTION, 'Is it live yet?', 'When will it be live?', 'How long will it take to deploy?', "Why isn’t it live yet?", 'Has it been pushed yet?', 'Did it go live?', 'ok, can we send the newsletter now?', 'Is it live? Can I send the email?']) {
    assert.equal(isStatusQuestionOnly(q), true, q);
    assert.equal(approved(owner(q, T(9))), false, q);
  }
  for (const q of ['', '?', null, 'it is live']) assert.equal(isStatusQuestionOnly(q), false, String(q));
});

test('an unclear earlier reply behind a question is never sent to the judge', async () => {
  const ev = events(owner('sounds good', T(5)), owner(QUESTION, T(9)));
  assert.equal(queryApprovalOf(ev, H, AFTER).judgeCandidate, undefined);
  const r = await queryApprovalOfJudged(ev, H, AFTER, { judge: async () => { throw new Error('must not call judge'); }, mode: 'decide' });
  assert.equal(r.approved, false);
  assert.equal(r.judge, undefined);
});

test('the kill switch restores last-message-only reading', () => {
  const prev = process.env.ASK_COMPLAINT_SKIP_DISABLED;
  process.env.ASK_COMPLAINT_SKIP_DISABLED = '1';
  try { assert.equal(approved(pick('Yes, ship it', T(5)), owner(QUESTION, T(9))), false); } finally {
    if (prev === undefined) delete process.env.ASK_COMPLAINT_SKIP_DISABLED; else process.env.ASK_COMPLAINT_SKIP_DISABLED = prev;
  }
});
