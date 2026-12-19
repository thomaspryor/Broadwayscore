'use strict';

// BRO-6918: delivery history survives fresh checkouts and lost stamp commits.
// Stable keys also protect concurrent runs between the history read and send.
const { createHash } = require('crypto');
const { buildDailyReport, dayKeyET } = require('./scheduled-email-count-rules');
const { fetchOwnerEmailsSince } = require('./resend-owner-emails');
const { buildIdempotencyKey } = require('./resend-send-retry');

async function loadScheduledSendHistory({ apiKey, recipient, now = new Date(), fetchEmails = fetchOwnerEmailsSince }) {
  if (!apiKey || !recipient) throw new Error('RESEND_API_KEY and recipient are required for the send guard');
  const dayKey = dayKeyET(now.toISOString());
  // Start before ET midnight, including the 25-hour fall DST day. The planner
  // below filters to the precise calendar day; strict rejects truncated feeds.
  const sinceMs = Date.parse(`${dayKey}T00:00:00Z`) - 24 * 3600 * 1000;
  const emails = await fetchEmails({ apiKey, ownerEmail: recipient, sinceMs, strict: true });
  if (!Array.isArray(emails)) throw new Error('Cannot verify send history');
  return { emails, dayKey };
}

function redditEvent(subject) {
  return String(subject).replace(/^(?:Reddit post ready|Updated Reddit post|Still ready to post): /, '');
}

function redditShow(subject) {
  return redditEvent(subject).replace(/ \(\d{1,3}\/100\) for r\/(\w+)$/, ' for r/$1');
}

function planScheduledSend({ sender, recipient, subject, history, force = false }) {
  if (!['opening-digest', 'reddit-post-ready'].includes(sender)) throw new Error(`Unsupported guarded sender: ${sender}`);
  const bucket = buildDailyReport(history.emails, recipient).get(history.dayKey);
  const subjects = bucket?.senders.get(sender)?.subjects || [];
  const event = redditEvent(subject);
  // History is not necessarily ordered. Only the latest score for this show
  // and subreddit can make a new draft redundant; scores may move back.
  const owner = String(recipient).toLowerCase();
  const relevant = sender === 'reddit-post-ready' ? history.emails.filter(e => {
    const to = Array.isArray(e.to) ? e.to : [e.to];
    return to.some(t => String(t || '').toLowerCase() === owner)
      && dayKeyET(e.created_at) === history.dayKey
      && /^(?:Reddit post ready|Updated Reddit post|Still ready to post): /.test(e.subject || '')
      && redditShow(e.subject) === redditShow(subject);
  }).sort((a, b) => Date.parse(String(b.created_at).replace(' ', 'T').replace(/\+00$/, 'Z')) - Date.parse(String(a.created_at).replace(' ', 'T').replace(/\+00$/, 'Z'))) : [];
  const alreadySent = sender === 'opening-digest' ? subjects.length > 0 : relevant.length > 0
    && (force ? relevant[0].subject === subject : redditEvent(relevant[0].subject) === event);
  // The count changes after every successful send, including a return to an
  // earlier score, but remains stable across retries and concurrent runs.
  const eventKey = sender === 'reddit-post-ready' ? createHash('sha256').update(`${event}\n${relevant.length}`).digest('hex') : '';
  const idempotencyKey = buildIdempotencyKey(sender, history.dayKey, recipient, eventKey);
  return { alreadySent, idempotencyKey };
}

module.exports = { loadScheduledSendHistory, planScheduledSend };
