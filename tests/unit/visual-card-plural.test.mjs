import test, { after } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTmpDir } from '../../scripts/lib/tmpdir-for-tests.js';
import assert from 'node:assert/strict';
import { ownerWakeText, queryApprovalOf, queryApprovalOfJudged, walkTranscript } from '../../scripts/lib/transcript-scan.mjs';

const record = { type: 'user', origin: { kind: 'human' }, projectsUserTurn: true };
const tap = question => `<wake reason="mention"><message trigger="true" from="human" trust="principal">Chose &quot;Yes, put it live&quot; on the decision card asking &quot;${question}&quot;</message></wake>`;

test('visual card taps recognize singular and plural page, design, and layout', () => {
  for (const question of [
    'Use this new wording on UK tour pages?',
    'Use this new wording on the page?',
    'Use these designs?',
    'Use this design?',
    'Use these layouts?',
    'Use this layout?',
  ]) assert.equal(ownerWakeText(record, tap(question)), 'Yes, put it live', question);
});

test('a non-visual card cannot approve even when it mentions pages', () => {
  const question = 'Run the database backfill for these pages?';
  assert.equal(ownerWakeText(record, tap(question)), `Chose "Yes, put it live" on the decision card asking "${question}"`);
});

// The text reader can return the right button label but give it the opposite meaning.
// Exercise the release decision, including the path that can consult a judge.
const dir = makeTmpDir(after, 'visual-question-');
const hash = 'abcdef1234567890';
const cutoff = { after: '2026-12-24T12:00:00Z' };
function events(question, { content, label = 'Yes', queued = false, stale = false, trusted = true } = {}) {
  const timestamp = stale ? '2026-12-24T11:00:00Z' : '2026-12-24T13:00:00Z';
  const body = content ?? tap(question).replace('Yes, put it live', label)
    .replace('trust="principal"', trusted ? 'trust="principal"' : 'trust="guest"');
  const entry = queued
    ? { type: 'attachment', timestamp, attachment: { ...record, type: 'queued_command', commandMode: 'prompt', prompt: body } }
    : { ...record, timestamp, message: { role: 'user', content: body } };
  const file = join(dir, 'tap.jsonl');
  writeFileSync(file, JSON.stringify(entry) + '\n');
  const log = walkTranscript(file);
  assert.equal(log.some(e => e.kind === 'user_text' && e.threadOwner === true), trusted, question);
  return log;
}

const approvals = [
  'Use this wording on the tour pages?', 'Use this new layout?',
  'Use this new wording on UK tour pages?', 'Use this new wording on the page?',
  'Use these designs?', 'Use this layout?', 'Does it look right?',
  'Do the screenshots look good?', 'Put the moved critics loved/gripes block live?', 'Does this work well on mobile?',
  'Should we ship the “new landing page”?', 'Ship the "login button"?', 'Ship the dark-mode layout?',
  'Should we ship the home page?', 'Should we ship the page?', 'Ship the layout live?', 'Should we publish the updated design?',
  'Ship the mobile fixes?', 'Put this live?', 'Should we ship it?', 'Does the "design" look ready?',
  'Put the new “Was it worth seeing?” wording live on closed shows?',
];
const other = [
  'Should we hold these pages until next week?', "Should we 'ship' the footer?", '"Ship the footer?"', 'Keep the existing layouts instead?',
  'Should we leave this page alone?', 'Do you want to delay the new design?',
  'Keep these screenshots private?', 'Would you like to see the new layouts?',
  'Change this show page later?', 'Shall I ask someone else about these pages?',
  'Do you want to cancel the wording change on this page?', 'Show these screenshots?',
  'Use the old design instead?', 'Use this layout as a preview?', 'Use this page as a reference?',
  'Use these layouts if we get approval?', 'Put this live when it is ready?',
  'Ship it unless something changes?', 'Do not ship the page?', 'Don’t put this live?',
  'Does the page look good? Should we wait?', 'Do the old layouts look good?',
  'Should we ship the printer?', 'Ship the email list?', 'Ship the email copy?',
  'Ship the audience list?', 'Should we ship the page… later?', 'Ship the layout — later?',
  'Ship the “do not publish” design?', 'Ship the “show page after approval”?',
  'Ship the “login button or wait”?', 'Ship the “email list”?', 'Ship the "hold" layout?',
  'Ship the layout to the printer?', 'Ship the page or wait?', 'Ship the page, but not yet?',
  'Ship the page next week?', 'Put the page live after review?',
  'Discuss “Ship the layout?”', 'Is the “Put it live” copy accurate?',
  'Put the "migration" wording live?', 'Send the design to a reviewer?', 'Run the database backfill for these pages?',
];

test('a yes to waiting, previewing or another decision stays a hard stop before the judge', async () => {
  let calls = 0;
  const judge = async () => { calls++; return { decision: 'approve', confidence: 1 }; };
  for (const q of other) {
    for (const [queued, label] of [[false, 'Yes'], [true, 'Yes, ship it']]) {
      const log = events(q, { queued, label });
      const verdict = queryApprovalOf(log, hash, cutoff);
      assert.equal(verdict.approved, false, q);
      assert.equal(verdict.tier, 'hard-stop', q);
      assert.equal(verdict.reason, 'decision card is not a visual approval', q);
      assert.equal(verdict.judgeCandidate, undefined, q);
      const judged = await queryApprovalOfJudged(log, hash, cutoff, {
        judge, mode: 'decide', logPath: join(dir, 'judge.jsonl'), env: {}, keys: {},
      });
      assert.equal(judged.approved, false, q);
      assert.equal(judged.judge, undefined, q);
    }
  }
  assert.equal(calls, 0);
});

test('recognized questions still require a fresh, trusted, affirmative answer', () => {
  for (const q of approvals) {
    for (const queued of [true, false]) {
      const approved = opts => queryApprovalOf(events(q, { queued, ...opts }), hash, cutoff).approved;
      assert.equal(approved({ label: 'Yes, ship it' }), true, q);
      const namedRelease = /^(?:Should we )?(?:ship|publish|put) the /i.test(q);
      assert.equal(approved({}), namedRelease, q);
      if (/^(?:Does|Do|Use) /.test(q)) assert.equal(approved({ label: 'Go live' }), false, q);
      for (const opts of [{ label: 'No' }, { label: 'Wait' }, { label: 'Ship it', stale: true }, { label: 'Ship it', trusted: false }]) {
        assert.equal(approved(opts), false, q);
      }
    }
  }
});


test('a card batched with a second decision cannot approve both, in either order', async () => {
  let calls = 0;
  const judge = async () => { calls++; return { decision: 'approve', confidence: 1 }; };
  for (const queued of [false, true]) {
    const yes = tap('Ship the page?');
    const keep = tap('Leave this layout alone?').replace('Yes, put it live', 'Yes');
    // Untrusted context cannot grant or revoke an actual principal's decision.
    for (const [owner, guest, expected] of [[yes, keep, true], [keep, yes, false]]) {
      const content = owner.replace('</wake>', '') + guest.replace(/^<wake[^>]*>/, '').replace('trust="principal"', 'trust="guest"');
      assert.equal(queryApprovalOf(events('', { queued, content }), hash, cutoff).approved, expected);
    }
    const plain = keep.replace(/Chose [^<]+/, 'Yes');
    for (const [first, next] of [[yes, keep], [keep, yes], [keep, plain], [plain, keep], [yes, yes]]) {
      const content = first.replace('</wake>', '') + next.replace(/^<wake[^>]*>/, '');
      const log = events('', { queued, content });
      const result = await queryApprovalOfJudged(log, hash, cutoff, {
        judge, mode: 'decide', logPath: join(dir, 'judge.jsonl'), env: {}, keys: {},
      });
      assert.equal(result.approved, false);
      assert.equal(result.tier, 'hard-stop');
      assert.equal(result.reason, 'decision card is not a visual approval');
    }
  }
  assert.equal(calls, 0);
});

test('ordinary principal text retains its lines even when delivered together', () => {
  const plain = text => '<message trigger="true" from="human" trust="principal">' + text + '</message>';
  const text = '<wake>' + plain('First line.\nSecond line.') + plain('Show me the preview.') + '</wake>';
  assert.equal(ownerWakeText(record, text), 'First line.\nSecond line.\nShow me the preview.');
});
