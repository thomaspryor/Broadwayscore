// BRO-7693: every email we write to a reader ends with the owner's closing line,
// just above the sign-off. One check across every builder, so a new email type
// or an inline rewrite that drops the line fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { READER_REPLY_CLOSING_LINE } = require('./reader-reply-closing.js');
const drafts = require('./feedback-reply-drafts.js');
const sub = require('./submission-decision.js');

const endsWithClosing = (text, signOff) =>
  assert.ok(text.endsWith(`${READER_REPLY_CLOSING_LINE}\n\n${signOff}`), `missing closing line:\n${text}`);

test('every feedback reply type ends with the closing line', () => {
  for (const type of ['fixed', 'reviews-added', 'show-added', 'praise', 'content', 'feature', 'acknowledged']) {
    const { text } = drafts.buildReplyText(type, 'Sam', 'Hamilton', { url: 'https://broadwayscorecard.com/show/x' });
    endsWithClosing(text, 'Tom');
  }
});

test('every review-form email ends with the closing line', () => {
  endsWithClosing(sub.approvedEmailText('https://x.com/r'), 'Tom');
  endsWithClosing(sub.alreadyListedEmailText('https://x.com/r', null), 'Tom');
  for (const kind of ['no-url', 'not-a-review-page', 'other']) {
    endsWithClosing(sub.rejectEmailText(kind, 'https://x.com/r'), 'Tom');
  }
});

test('the review-submission workflow builds its approved email from the shared helper', async () => {
  const fs = await import('node:fs');
  const wf = fs.readFileSync(new URL('../../.github/workflows/process-review-submission.yml', import.meta.url), 'utf8');
  assert.ok(!/text:"Great news!/.test(wf), 'approved email text is inline again; use approvedEmailText()');
  assert.ok(wf.includes('d.approvedEmailText(e.REVIEW_URL)'));
});

// BRO-9302 (owner, 2026-12-14): reader emails greeted by full name, carried a
// trademark sign and said "we". One voice check over every builder that writes
// to a reader, so a new type or a reworded one cannot drift back.
test('every reader email is in Tom\'s voice (first name, "I", no trademark sign)', async () => {
  const { voiceProblems } = require('./reader-voice.js');
  const ff = require('./fixed-followup.js');
  const texts = [];
  for (const type of ['fixed', 'reviews-added', 'show-added', 'praise', 'content', 'feature', 'acknowledged']) {
    texts.push(drafts.buildReplyText(type, 'Terrence Mosley', 'Falls for Jodie', { url: 'https://broadwayscorecard.com/show/x' }).text);
  }
  texts.push(sub.approvedEmailText('https://x.com/r'), sub.alreadyListedEmailText('https://x.com/r', 'https://broadwayscorecard.com/show/x'));
  for (const kind of ['no-url', 'social-post', 'not-a-review-page', 'outside-market', 'untracked-outlet', 'other']) texts.push(sub.rejectEmailText(kind, 'https://x.com/r'));
  texts.push((await ff.buildReaderReply({ reader: { name: 'Terrence Mosley', show: 'Falls for Jodie' }, fixNote: null })).text);
  texts.push((await ff.buildReaderReply({ reader: { name: 'Terrence Mosley', show: 'Falls for Jodie' }, fixNote: 'x', complete: async () => 'The page credited the wrong outlet for one review. I moved it to the right outlet, and the link now goes to the right review.' })).text);
  for (const t of texts) {
    assert.deepEqual(voiceProblems(t, { fullName: 'Terrence Mosley' }), [], t);
    assert.ok(!/Mosley/.test(t), `last name in greeting:\n${t}`);
  }
});
