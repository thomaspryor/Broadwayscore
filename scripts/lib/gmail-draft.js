'use strict';

/**
 * Create a Gmail DRAFT in the owner's mailbox (BRO-9164). Never sends.
 *
 * Owner rule (2026-11-17, BRO-7693): nothing goes to a reader without the owner
 * reading it first. This helper only ever calls users/me/drafts (create). It
 * has no send path on purpose: the owner opens Gmail, reads the draft, and
 * presses Send himself.
 *
 * Auth: the same GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN
 * grant finance-ingest.yml uses (gmail.modify, which includes drafts.create).
 * When the grant is missing or revoked this returns { ok: false, reason } and
 * the caller falls back to a mailto: link; renewing the grant is the existing
 * one-tap flow in scripts/lib/gmail-reauth.js.
 *
 * Pure MIME builder plus one network call with an injectable fetch, so the
 * test proves the endpoint and the encoded message without the network.
 */

const { READER_REPLY_CLOSING_LINE } = require('./reader-reply-closing');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRAFTS_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/drafts';
const MESSAGES_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';
const THREADS_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/threads';
const TIMEOUT_MS = 20000;
// The reports a draft made here answers ("1261,1262"). Gmail rewrites a draft someone edits, so this plus a text-only body means untouched.
const OURS_HEADER = 'X-Scorecard-Draft';

// RFC 2047 encoded-word for a header value that is not plain ASCII.
function encodeHeader(value) {
  const v = String(value == null ? '' : value).replace(/[\r\n]+/g, ' ');
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, 'utf8').toString('base64')}?=`;
}

function isPlainAddress(addr) {
  return typeof addr === 'string' && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(addr.trim());
}

/** Message-ID header value, kept only when it is one well-formed <id>. */
function cleanMessageId(v) {
  const m = String(v || '').trim().match(/^<[^<>\s]+>$/);
  return m ? m[0] : null;
}

/** "Re: <subject>" for a reply, without stacking a second "Re:". */
function replySubject(subject) {
  const s = String(subject || '').trim();
  return /^re:/i.test(s) ? s : `Re: ${s}`;
}

/** RFC 2822 message, base64url as the Gmail API wants it in `raw`. inReplyTo makes it a reply. */
function buildRawMessage({ to, subject, text, inReplyTo = null, reports = [] }) {
  if (!isPlainAddress(to)) throw new Error('draft needs one plain recipient address');
  const parent = cleanMessageId(inReplyTo);
  const lines = [
    `To: ${to.trim()}`,
    `Subject: ${encodeHeader(subject)}`,
    ...(parent ? [`In-Reply-To: ${parent}`, `References: ${parent}`] : []),
    ...(reports.length ? [`${OURS_HEADER}: ${reports.map(Number).join(',')}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(String(text || '').replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'),
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64url');
}

async function accessToken(env, fetchImpl) {
  const { GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN } = env;
  if (!GMAIL_CLIENT_ID || !GMAIL_CLIENT_SECRET || !GMAIL_REFRESH_TOKEN) return { reason: 'no-gmail-credentials' };
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: GMAIL_CLIENT_ID, client_secret: GMAIL_CLIENT_SECRET, refresh_token: GMAIL_REFRESH_TOKEN, grant_type: 'refresh_token' }).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) return { reason: `gmail-token-${body.error || res.status}` };
  return { token: body.access_token };
}

const FORMSPREE_FROM = 'formspree.io';
const DAY_S = 86400;
const hdr = (msg, name) => (((msg && msg.payload && msg.payload.headers) || []).find((h) => String(h.name).toLowerCase() === name.toLowerCase()) || {}).value || null;

/**
 * The Formspree notification this reader's report arrived in (BRO-9302): the
 * owner wants the reply to sit in that Gmail thread, so he opens the report and
 * the answer is right there. Picks the notification that names the reader's
 * address and is closest in time to the report. null when none is found.
 */
async function findSubmissionMessage({ token, readerEmail, submittedAtIso, fetchImpl }) {
  // No submission time on hand: the newest notification naming this reader in the last 120 days.
  const known = Number.isFinite(Date.parse(submittedAtIso || ''));
  const at = known ? Math.floor(Date.parse(submittedAtIso) / 1000) : Math.floor(Date.now() / 1000);
  const window = known ? `after:${at - 3 * DAY_S} before:${at + 2 * DAY_S}` : 'newer_than:120d';
  // A reader who emailed us (BRO-10282) has no notification: the report is their own mail, sent at that exact time.
  const q = encodeURIComponent(known
    ? `{(from:${FORMSPREE_FROM} "${readerEmail.trim()}") from:${readerEmail.trim()}} ${window}`
    : `from:${FORMSPREE_FROM} "${readerEmail.trim()}" ${window}`);
  const list = await fetchImpl(`${MESSAGES_URL}?maxResults=${known ? 15 : 5}&q=${q}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body = await list.json().catch(() => ({}));
  if (!list.ok || !Array.isArray(body.messages) || !body.messages.length) return null;
  let best = null;
  for (const m of body.messages) {
    const r = await fetchImpl(`${MESSAGES_URL}/${encodeURIComponent(m.id)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=Subject&metadataHeaders=From`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const msg = await r.json().catch(() => ({}));
    if (!r.ok || !msg.threadId) continue;
    const gap = Math.abs(Number(msg.internalDate || 0) / 1000 - at);
    const from = String(hdr(msg, 'From') || '').toLowerCase();
    if (from.includes(readerEmail.trim().toLowerCase()) && gap > 120) continue; // some other mail of theirs
    if (!best || gap < best.gap) best = { gap, sentAt: Number(msg.internalDate) || null, id: msg.id || m.id, threadId: msg.threadId, messageId: cleanMessageId(hdr(msg, 'Message-ID')), subject: hdr(msg, 'Subject') };
  }
  return best && best.messageId ? { id: best.id, sentAt: best.sentAt, threadId: best.threadId, messageId: best.messageId, subject: best.subject } : null;
}

/**
 * Whether the owner already answered this submission in its thread. Gmail files
 * every Formspree notification with the same subject into shared threads, so a
 * SENT message counts only when it replies to this notification (its
 * In-Reply-To/References name the notification's Message-ID: covers a resend to
 * a corrected address, #1203) or is addressed to this reader after the report came in: a reader who answers one of
 * the owner's own mails sits under that mail, which is no answer to them (BRO-10282).
 */
async function ownerRepliedInThread({ token, threadId, parentMessageId, parentSentAt = null, readerEmail, fetchImpl }) {
  const q = ['To', 'In-Reply-To', 'References'].map((h) => `metadataHeaders=${h}`).join('&');
  const r = await fetchImpl(`${THREADS_URL}/${encodeURIComponent(threadId)}?format=metadata&${q}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const t = await r.json().catch(() => ({}));
  if (!r.ok || !Array.isArray(t.messages)) return false;
  const parentId = cleanMessageId(parentMessageId);
  const reader = String(readerEmail || '').trim().toLowerCase();
  return t.messages.some((m) => {
    const labels = m.labelIds || [];
    if (!labels.includes('SENT') || labels.includes('DRAFT')) return false;
    const refs = `${hdr(m, 'In-Reply-To') || ''} ${hdr(m, 'References') || ''}`;
    if (parentId && refs.includes(parentId)) return true;
    if (parentSentAt && Number(m.internalDate) && Number(m.internalDate) < parentSentAt) return false;
    return Boolean(reader) && String(hdr(m, 'To') || '').toLowerCase().includes(reader);
  });
}

const decodeSnippet = (s) => String(s || '')
  .replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ').trim();

/** Whether an existing draft holds this same text (Gmail's snippet is its opening, about 200 chars). */
async function draftHasText({ token, draftId, text, fetchImpl }) {
  const r = await fetchImpl(`${DRAFTS_URL}/${encodeURIComponent(draftId)}?format=minimal`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const d = await r.json().catch(() => ({}));
  const snippet = decodeSnippet(d && d.message && d.message.snippet);
  const want = decodeSnippet(text).slice(0, 80);
  return Boolean(r.ok && snippet && want && snippet.startsWith(want.slice(0, Math.min(want.length, snippet.length))));
}

const READER_INBOXES = ['hi@broadwayscorecard.com', 'updates@broadwayscorecard.com'];

/** Whether a Gmail thread holds a form notification, or mail from this reader to our reader inboxes. */
async function isReaderMessageThread({ get, threadId, to }) {
  if (!threadId) return false;
  const t = await get(`${THREADS_URL}/${encodeURIComponent(threadId)}?format=metadata&${['From', 'To', 'Cc', 'Delivered-To'].map((h) => `metadataHeaders=${h}`).join('&')}`);
  const reader = String(to || '').trim().toLowerCase();
  return (Array.isArray(t.messages) ? t.messages : []).some((m) => {
    if ((m.labelIds || []).includes('DRAFT')) return false;
    const from = String(hdr(m, 'From') || '').toLowerCase();
    if (from.includes(FORMSPREE_FROM)) return true;
    const sentTo = ['To', 'Cc', 'Delivered-To'].map((h) => String(hdr(m, h) || '').toLowerCase()).join(' ');
    return Boolean(reader) && from.includes(reader) && READER_INBOXES.some((a) => sentTo.includes(a));
  });
}

/**
 * One reply per reader (owner, 2026-12-28). When an unsent reply to them is already waiting, the news
 * goes into that draft: added above the closing line if nobody has touched it, otherwise left exactly
 * as he has it (otherDraft: the owner email says so and carries the wording).
 * The header says which reports it answers, so a retry with freshly worded text adds nothing twice.
 * An acknowledgement ("I'm looking into it") is not a reply to fold into.
 * @returns {Promise<object|null>} null: no such draft, or Gmail could not say; make a new one
 */
async function foldIntoWaitingDraft({ token, to, addition, reports, fetchImpl }) {
  const headers = { Authorization: `Bearer ${token}` };
  const get = async (url) => {
    const r = await fetchImpl(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return r.ok ? r.json().catch(() => ({})) : {};
  };
  const list = await get(`${DRAFTS_URL}?maxResults=10&q=${encodeURIComponent(`to:${to.trim()} newer_than:7d`)}`);
  for (const d of Array.isArray(list.drafts) ? list.drafts : []) {
    const { message: m } = await get(`${DRAFTS_URL}/${encodeURIComponent(d.id)}?format=full`);
    if (!m || /looking into (it|this)/i.test(decodeSnippet(m.snippet))) continue;
    const payload = m.payload || {};
    const waiting = { ok: true, id: d.id, existing: true };
    const body = payload.mimeType === 'text/plain' && payload.body && payload.body.data
      ? Buffer.from(payload.body.data, 'base64url').toString('utf8').replace(/\r\n/g, '\n') : '';
    const at = body.lastIndexOf(READER_REPLY_CLOSING_LINE);
    const answers = String(hdr(m, OURS_HEADER) || '').split(',').map(Number).filter(Boolean);
    if (!answers.length || at < 0) {
      // BRO-10282: an unsent weekly-sheet mail to a volunteer who is also a reader was taken for the
      // answer to their report, so no reply was drafted. An unmarked draft counts only in a thread
      // that holds the reader's own message to us.
      if (await isReaderMessageThread({ get, threadId: m.threadId, to })) return { ...waiting, otherDraft: true };
      continue;
    }
    if (reports.every((n) => answers.includes(n))) return waiting;
    const raw = buildRawMessage({ to, subject: hdr(m, 'Subject'), text: `${body.slice(0, at)}${addition}\n\n${body.slice(at)}`, inReplyTo: hdr(m, 'In-Reply-To'), reports: [...new Set([...answers, ...reports])] });
    const res = await fetchImpl(`${DRAFTS_URL}/${encodeURIComponent(d.id)}`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { raw, ...(m.threadId ? { threadId: m.threadId } : {}) } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return res.ok ? { ...waiting, added: true } : { ...waiting, otherDraft: true };
  }
  return null;
}

/**
 * @param {{to: string, subject: string, text: string, addition?: string|null, reports?: number[], repliedSinceIso?: string|null, threadWithSubmission?: boolean, skipIfAnswered?: boolean, env?: object, fetchImpl?: Function}} p
 *   addition: this reply without its greeting and sign-off, to go into a reply already waiting for them
 *   reports: the report numbers this reply answers; needed with addition
 *   threadWithSubmission: make the draft a reply in the reader's Formspree notification thread (found
 *   by address and repliedSinceIso); falls back to a standalone draft when that email is not found
 *   repliedSinceIso: skip (alreadyReplied) when the owner sent this address any mail since then
 *   skipIfAnswered: false for a second, different reply to the same report (the "it's live now"
 *   note after an acknowledgement), which an earlier answer must not suppress
 * @returns {Promise<{ok: true, id: string, existing?: boolean} | {ok: false, reason: string}>}  never throws
 */
async function createGmailDraft({ to, subject, text, addition = null, reports = [], repliedSinceIso = null, threadWithSubmission = false, skipIfAnswered = true, env = process.env, fetchImpl = fetch }) {
  try {
    if (env.GMAIL_DRAFTS_DISABLED === '1') return { ok: false, reason: 'disabled' };
    buildRawMessage({ to, subject, text }); // validates the address before any network call
    const auth = await accessToken(env, fetchImpl);
    if (!auth.token) return { ok: false, reason: auth.reason };
    const parent = threadWithSubmission
      ? await findSubmissionMessage({ token: auth.token, readerEmail: to, submittedAtIso: repliedSinceIso, fetchImpl }).catch(() => null)
      : null;
    // A reply to this notification in its thread means he already answered (#1203).
    if (skipIfAnswered && parent && await ownerRepliedInThread({ token: auth.token, threadId: parent.threadId, parentMessageId: parent.messageId, parentSentAt: parent.sentAt, readerEmail: to, fetchImpl }).catch(() => false)) {
      return { ok: false, reason: 'already-replied', alreadyReplied: true };
    }
    const draftSubject = parent ? replySubject(parent.subject || subject) : subject;
    const raw = buildRawMessage({ to, subject: draftSubject, text, inReplyTo: parent && parent.messageId, reports });
    // Owner, 2026-12-11: he often answers a reader by hand before the report
    // closes. If he already sent this reader anything since the report came in,
    // make no draft (a check that fails leaves the draft to be made).
    if (skipIfAnswered && repliedSinceIso) {
      const after = Math.floor(Date.parse(repliedSinceIso) / 1000);
      const sq = encodeURIComponent(`in:sent to:${to.trim()} after:${after}`);
      const sent = await fetchImpl(`${MESSAGES_URL}?maxResults=1&q=${sq}`, { headers: { Authorization: `Bearer ${auth.token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const sentBody = await sent.json().catch(() => ({}));
      if (sent.ok && Array.isArray(sentBody.messages) && sentBody.messages.length) return { ok: false, reason: 'already-replied', alreadyReplied: true };
    }
    if (addition) {
      const waiting = await foldIntoWaitingDraft({ token: auth.token, to, addition, reports, fetchImpl });
      if (waiting) return waiting;
    }
    // Idempotent: a retry after a failed run must not stack a second draft.
    // Formspree subjects are all alike, so a threaded draft is matched by thread.
    const q = encodeURIComponent(`to:${to.trim()} subject:"${String(draftSubject || '').replace(/"/g, '')}"`);
    const found = await fetchImpl(`${DRAFTS_URL}?maxResults=10&q=${q}`, { headers: { Authorization: `Bearer ${auth.token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const foundBody = await found.json().catch(() => ({}));
    // Same thread is not enough: an unsent acknowledgement draft to the same
    // reader sits there too, so a threaded draft must also hold this text.
    let same = null;
    for (const d of (!addition && found.ok && Array.isArray(foundBody.drafts) ? foundBody.drafts : [])) {
      if (!parent) { same = d; break; }
      if (!(d.message && d.message.threadId === parent.threadId)) continue;
      if (await draftHasText({ token: auth.token, draftId: d.id, text, fetchImpl }).catch(() => false)) { same = d; break; }
    }
    if (same) return { ok: true, id: same.id, existing: true, ...(parent ? { threaded: true } : {}) };
    const res = await fetchImpl(DRAFTS_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: parent ? { raw, threadId: parent.threadId } : { raw } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.id) return { ok: false, reason: `gmail-drafts-${res.status}` };
    return { ok: true, id: body.id, ...(parent ? { threaded: true } : {}) };
  } catch (err) {
    return { ok: false, reason: String(err && err.message || err).slice(0, 120) };
  }
}

module.exports = { accessToken, buildRawMessage, replySubject, cleanMessageId, findSubmissionMessage, ownerRepliedInThread, encodeHeader, isPlainAddress, createGmailDraft, READER_INBOXES, DRAFTS_URL, MESSAGES_URL, THREADS_URL, TOKEN_URL };
