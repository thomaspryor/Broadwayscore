// BRO-10558: a reader asked by email whether their own review had gone through.
// The sorter called it "personal", so nothing started and the drafted reply only
// said thanks, to the name on the mail account instead of the name they signed.
// Every message here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { settleItems, workPath } = require('../../scripts/lib/feedback-needs-work.js');
const { shouldSendThankYouNow } = require('../../scripts/lib/feedback-thank-you-gate.js');
const { buildCategorizationPrompt } = require('../../scripts/lib/feedback-categorize.js');
const { signedName, ownWords, toSubmission } = require('../../scripts/lib/feedback-email-intake.js');

const settle = (message, nothingToDo, row = {}, category = null) => settleItems([{ submissionNumber: 1, category: nothingToDo === 'praise' ? 'Praise' : 'Other', contentRequest: false, nothingToDo, summary: 'A kind note from a reader.', recommendedAction: 'None.', ...row }], [{ category, message }])[0];

test('a question or doubt is never settled with a thank-you, whatever the sorter calls it', () => {
  for (const message of [
    "Hi Tom. I wasn’t sure if my Wicked review was accepted. Great show!",
    "I am not sure my rating saved. Love the site.",
    'Not able to tell whether anyone sees what I write, but the show was lovely.',
    "I can't find my old ratings. Thank you for all you do.",
    "I don't know if my account worked.",
    'Just wondering if you ever list tours.',
    'Is this only for New York?',
    'Love it. Could you remove my email.',
    'Lovely site. Please delete my account.',
    'The stars were confusing but I like it.',
  ]) for (const why of ['praise', 'personal']) {
    const item = settle(message, why);
    assert.equal(item.needsWork, true, `${why}: ${message}`);
    assert.equal(workPath(item), 'worker');
    assert.equal(shouldSendThankYouNow(item), false);
  }
});

test('the sorter\'s own account of a question overrules its "nothing to do"', () => {
  assert.equal(settle('My review, hopefully it is in.', 'personal', { summary: 'The reader writes to ask whether their review was submitted.' }).needsWork, true);
  assert.equal(settle('My review, hopefully it is in.', 'personal', { recommendedAction: 'Follow up with the reader directly; no site change required.' }).needsWork, true);
});

test('kind words still get their thank-you, and spam still starts nothing', () => {
  for (const message of ['I love this site. Keep up the great work!', 'Thank you so much, please keep going!', 'Best theater site there is.']) {
    const item = settle(message, 'praise', { recommendedAction: 'No follow-up needed; nothing was requested.' });
    assert.equal(item.needsWork, false, message);
    assert.equal(shouldSendThankYouNow(item), true);
  }
  const spam = settle('Can you add our link? We ask for a reply.', 'spam', { summary: 'A marketer asks for a link.' });
  assert.equal(workPath(spam), 'none');
  assert.equal(shouldSendThankYouNow(spam), false);
  assert.equal(settle('See https://x.example/a?b=1 for my blog post praising you.', 'praise').needsWork, false);
});

test('the sorter is told a question about the reader\'s own review needs an answer, and to leave names out', () => {
  const p = buildCategorizationPrompt([{ category: null, message: 'x' }]);
  assert.match(p, /reader asking about their own review, rating, account or emails/);
  assert.match(p, /never use a name they gave or signed with/);
});

test('the signed name wins over the mail account\'s name', () => {
  const titles = new Set(['wicked', 'ann']);
  const s = (w, o = {}) => signedName(w, { titles, accountName: 'ROBERTO SAMPLE', ...o });
  assert.equal(s('Such a great show.Bob'), 'Bob');
  assert.equal(s('Such a great show.\n\nBob'), 'Bob');
  assert.equal(s('Add more tours\n\nThanks,\n- Bob'), 'Bob');
  assert.equal(s('Add more tours\nMany thanks,\nBob Sample'), 'Bob Sample');
  for (const w of ['Please add this show.\nWicked', 'Loved it.Wicked', 'It was great.\nThanks Tom', 'Loved it.\nTom', 'Loved it.\nBravo', 'I went.\nMerry Christmas', 'Loved it.\nThanks', 'see broadway.com', 'my list\nCompany', 'Loved it.', '']) assert.equal(s(w), null, w);
  assert.equal(s('Great show.Bob', { titles: null }), null);
  assert.equal(s('Nice\nThanks,\nBob', { titles: null }), 'Bob');
});

test('an emailed message carries the signed name, without the mail app\'s footer', () => {
  const msg = { internalDate: String(Date.parse('2027-01-02T10:00:00Z')), payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'ROBERTO SAMPLE <r@example.com>' }, { name: 'Subject', value: 'Re: Quick question' }], body: { data: Buffer.from('Did it save? Great show.Bob\nSent from the all new AOL app for iOS\n\nOn Friday, January 1, 2027, 6:46 PM, Tom <updates@broadwayscorecard.com> wrote:\n\nHi').toString('base64url') } } };
  const sub = toSubmission(msg, { titles: new Set(['wicked']) });
  assert.deepEqual([sub.name, sub.message], ['Bob', 'Did it save? Great show.Bob']);
  assert.equal(toSubmission(msg).name, 'ROBERTO SAMPLE');
  assert.equal(ownWords('Hi\nSent from Yahoo Mail for iPhone'), 'Hi');
  assert.equal(ownWords('Hi\nSent from my iPhone'), 'Hi');
  assert.equal(ownWords('Sent from a friend: the cast list is wrong.'), 'Sent from a friend: the cast list is wrong.');
});
