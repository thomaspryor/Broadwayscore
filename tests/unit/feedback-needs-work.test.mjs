// BRO-10023: a reader picked "content error" and asked whether a missing award
// was left out on purpose. The sorter called it a "Feature Request", nothing
// was started, and the drafted reply said "I've added it to my list". These
// tests hold the class: no reader ask may end in a thank-you with no work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { settleItems, workPath, takeForRun, roomToday, MAX_WORK_PER_DAY } = require('../../scripts/lib/feedback-needs-work.js');
const { shouldSendThankYouNow } = require('../../scripts/lib/feedback-thank-you-gate.js');
const { buildCategorizationPrompt } = require('../../scripts/lib/feedback-categorize.js');
const { buildReplyText } = require('../../scripts/lib/feedback-reply-drafts.js');
const IssueText = require('../../scripts/lib/feedback-issue-body.js');
const { buildNeedsReviewDiagnosis, isReaderAskBody } = require('../../scripts/lib/feedback-proposal.js');
const { cardOptsFromIssue } = require('../../scripts/lib/feedback-card-filer.js');
const { buildEscalationCard } = require('../../scripts/lib/plan-refusal-escalation.js');
const { buildAlert, describeOutcome } = require('../../scripts/notify-feedback-outcomes.js');

const one = (row, pick) => settleItems([{ submissionNumber: 1, contentRequest: false, ...row }], [{ category: pick }])[0];

test('the award report that got through: a reader-picked content error cannot be relabelled into a thank-you', () => {
  for (const category of ['Feature Request', 'Praise', 'Other']) {
    for (const nothingToDo of [null, 'praise', 'personal']) {
      const item = one({ category, nothingToDo }, 'content-error');
      assert.equal(item.needsWork, true, `${category}/${nothingToDo}`);
      assert.equal(item.category, 'Content Error');
      assert.equal(workPath(item), 'worker');
      assert.equal(shouldSendThankYouNow(item), false);
    }
  }
});

test('no category ends without work unless the model names why there is nothing to do', () => {
  for (const pick of ['bug', 'content-error', 'feature', 'praise', 'other', '', undefined]) {
    for (const category of ['Bug', 'Content Error', 'Feature Request', 'Praise', 'Other', 'Something new', undefined]) {
      for (const nothingToDo of [undefined, null, '', 'null', 'none', 'unsure', false]) {
        const item = one({ category, nothingToDo }, pick);
        assert.notEqual(workPath(item), 'none', `${pick}/${category}/${nothingToDo}`);
        assert.equal(shouldSendThankYouNow(item), false);
      }
    }
  }
});

test('kind words, notes to the owner and spam start nothing; only spam gets no thank-you', () => {
  assert.equal(workPath(one({ category: 'Praise', nothingToDo: 'praise', expectsAnswer: false }, 'praise')), 'none');
  assert.equal(shouldSendThankYouNow(one({ category: 'Praise', nothingToDo: 'praise', expectsAnswer: false }, 'praise')), true);
  assert.equal(shouldSendThankYouNow(one({ category: 'Other', nothingToDo: 'personal', expectsAnswer: false }, 'other')), true);
  const spam = one({ category: 'Other', nothingToDo: 'spam' }, 'content-error');
  assert.equal(workPath(spam), 'none');
  assert.equal(shouldSendThankYouNow(spam), false);
});

test('a message the model left out of its answer still starts work', () => {
  const items = settleItems([{ submissionNumber: 2, category: 'Praise', nothingToDo: 'praise', expectsAnswer: false }], [{ category: 'other' }, { category: 'praise' }]);
  assert.deepEqual(items.map((i) => [i.submissionNumber, i.needsWork]), [[1, true], [2, false]]);
  assert.equal(workPath(items[0]), 'worker');
});

test('a report past the diagnosis cap goes to a worker instead of being dropped', () => {
  const bug = one({ category: 'Bug' }, 'bug');
  assert.equal(workPath(bug, { diagnosisAttempts: 4, maxDiagnoses: 5 }), 'diagnose');
  assert.equal(workPath(bug, { diagnosisAttempts: 5, maxDiagnoses: 5 }), 'worker');
  assert.equal(workPath(one({ category: 'Content Error', contentRequest: true }, 'other'), { diagnosisAttempts: 5, maxDiagnoses: 5 }), 'content');
});

test('the sorter is told that a polite "is this left out on purpose?" is an error report', () => {
  const p = buildCategorizationPrompt([{ category: 'content-error', message: 'x' }]);
  assert.match(p, /left out[\s\S]*wasn't sure if that was intentional[\s\S]*"Content Error"/);
  assert.match(p, /"nothingToDo": null/);
});

test('a reply drafted before any work promises nothing', () => {
  for (const type of ['praise', 'acknowledged', 'feature', 'content']) {
    for (const show of ['Wicked', null]) {
      assert.doesNotMatch(buildReplyText(type, 'Jo', show).text, /\blist\b|keep it in mind|take a look|look into|working on it|get back to you|I'll add/i, type);
    }
  }
});

test('an idea becomes an issue and then a card that must end in an answer or a build', () => {
  const item = one({ category: 'Feature Request', summary: 'Sort by year', priority: 'Low' }, 'feature');
  const submission = { show: '', _date: '2026-12-28T01:22:00Z' };
  const body = IssueText.buildNeedsReviewBody({ item, submission, isContentRequest: false, reader: { message: 'x' } });
  const title = IssueText.buildIssueTitle(IssueText.needsReviewTitlePrefix(item), item.summary, { message: 'x' });
  assert.equal(isReaderAskBody(body), true);
  assert.ok(buildNeedsReviewDiagnosis(body, null), 'the closing reply step must recognise it');
  const opts = cardOptsFromIssue({ number: 9, title, body, labels: [{ name: 'needs-review' }] });
  assert.equal(opts.readerAsk, true);
  assert.equal(opts.diagnosis.summary, 'Sort by year');
  const { notes } = buildEscalationCard({ ...opts, startNow: true });
  assert.match(notes, /START-NOW/);
  assert.match(notes, /there is no list/);
  assert.match(notes, /anything new goes to the owner first/);
  assert.doesNotMatch(notes, /A reader reported a bug|could not resolve it/);
});

test('a message the spam filter held never jumps the worker queue', () => {
  const item = { ...one({ category: 'Feature Request', summary: 'Add a link' }, 'feature'), spamRescued: true };
  const body = IssueText.buildNeedsReviewBody({ item, submission: {}, isContentRequest: false, reader: { message: 'x' } });
  const opts = cardOptsFromIssue({ number: 9, title: 'Reader idea or question: x', body, labels: [] });
  assert.equal(opts.spamRescued, true);
  assert.equal(workPath({ category: 'Content Error', needsWork: true, spamRescued: true }), 'worker', 'never the automatic fixer');
  assert.match(buildEscalationCard(opts).notes, /confirm from an independent source/);
  assert.equal(cardOptsFromIssue({ number: 9, title: 'x', body: 'x', labels: [] }).spamRescued, false);
});

test('an answer with no usable rows stops the run so the messages are retried', () => {
  assert.throws(() => settleItems([], [{ category: 'bug' }]), /next run/);
  assert.throws(() => settleItems([{ submissionNumber: 9 }], [{ category: 'bug' }]), /next run/);
  assert.deepEqual(settleItems([], []), []);
});

test('a flood is held, not dropped, and the owner hears about it', () => {
  const now = Date.parse('2026-12-28T12:00:00Z');
  const store = { entries: Object.fromEntries([...Array(MAX_WORK_PER_DAY + 5)].map((_, i) => [i, { storedAt: new Date(now - i * 60000).toISOString() }])) };
  assert.equal(roomToday(store, { now }), 0);
  assert.equal(roomToday(store, { now: now + 3 * 86400000 }), MAX_WORK_PER_DAY);
  assert.equal(roomToday(null), MAX_WORK_PER_DAY);
  const subs = [3, 1, 2].map((d) => ({ _date: `2026-12-0${d}T00:00:00Z` }));
  const run = takeForRun(subs, { room: 2, perRun: 20 });
  assert.deepEqual(run.taken.map((s) => s._date.slice(8, 10)), ['01', '02'], 'oldest first');
  assert.equal(run.heldForFlood, 1);
  assert.equal(takeForRun(subs, { room: 30, perRun: 20 }).heldForFlood, 0);
  assert.match(buildAlert({ items: [{ category: 'Praise', needsWork: false, submissionId: 'a' }], heldForFlood: 4 }, 'success', '').description, /4 more are waiting/);
  const alert = buildAlert({ items: [], heldForFlood: 12, generatedAt: '2026-12-28T12:00:00Z' }, 'success', '');
  assert.match(alert.title, /12 messages held/);
  assert.equal(alert.severity, 'error');
});

test('the script routes through these decisions', () => {
  const src = readFileSync(new URL('../../scripts/process-feedback.js', import.meta.url), 'utf8');
  assert.match(src, /return settleItems\(parseCategorizedResponse/);
  assert.match(src, /takeForRun\(newSubmissions, \{ room,/);
  assert.match(src, /if \(route === 'worker'\) \{[\s\S]{0,200}diagnosis: null \}\);\s*continue;/);
  const wf = readFileSync(new URL('../../.github/workflows/process-feedback.yml', import.meta.url), 'utf8');
  assert.match(wf, /issueText\.needsReviewTitlePrefix\(item, \{ willAutoDispatch \}\)/);
});

test('titles for errors and content requests are unchanged', () => {
  assert.equal(IssueText.needsReviewTitlePrefix({ category: 'Bug' }), 'Bug report needs manual review (auto-diagnosis failed): ');
  assert.equal(IssueText.needsReviewTitlePrefix({ category: 'Content Error', contentRequest: true }), 'Content request needs review: ');
  assert.equal(IssueText.needsReviewTitlePrefix({ contentRequest: true }, { willAutoDispatch: true }), 'Content request auto-dispatched: ');
});

test('the owner report never says "handled" about a message nobody is on', () => {
  const idea = { category: 'Feature Request', needsWork: true, message: 'x' };
  assert.equal(describeOutcome(idea).needsYou, true, 'no issue means nobody has it');
  assert.equal(describeOutcome({ ...idea, issueNumber: 5 }).needsYou, false);
  const alert = buildAlert({ items: [
    { ...idea, issueNumber: 5, submissionId: 'a' },
    { category: 'Praise', needsWork: false, nothingToDo: 'praise', submissionId: 'b' },
    { category: 'Other', needsWork: false, nothingToDo: 'personal', submissionId: 'c' },
  ] }, 'success', '');
  assert.equal(alert.title, 'Feedback: 1 being worked on, 1 written to you, 1 with nothing to do');
  assert.doesNotMatch(alert.title + alert.description, /handled automatically/);
});
