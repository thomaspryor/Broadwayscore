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

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRAFTS_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/drafts';
const MESSAGES_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';
const TIMEOUT_MS = 20000;

// RFC 2047 encoded-word for a header value that is not plain ASCII.
function encodeHeader(value) {
  const v = String(value == null ? '' : value).replace(/[\r\n]+/g, ' ');
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, 'utf8').toString('base64')}?=`;
}

function isPlainAddress(addr) {
  return typeof addr === 'string' && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(addr.trim());
}

/** RFC 2822 message, base64url as the Gmail API wants it in `raw`. */
function buildRawMessage({ to, subject, text }) {
  if (!isPlainAddress(to)) throw new Error('draft needs one plain recipient address');
  const lines = [
    `To: ${to.trim()}`,
    `Subject: ${encodeHeader(subject)}`,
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

/**
 * @param {{to: string, subject: string, text: string, repliedSinceIso?: string|null, env?: object, fetchImpl?: Function}} p
 *   repliedSinceIso: skip (alreadyReplied) when the owner sent this address any mail since then
 * @returns {Promise<{ok: true, id: string, existing?: boolean} | {ok: false, reason: string}>}  never throws
 */
async function createGmailDraft({ to, subject, text, repliedSinceIso = null, env = process.env, fetchImpl = fetch }) {
  try {
    if (env.GMAIL_DRAFTS_DISABLED === '1') return { ok: false, reason: 'disabled' };
    const raw = buildRawMessage({ to, subject, text });
    const auth = await accessToken(env, fetchImpl);
    if (!auth.token) return { ok: false, reason: auth.reason };
    // Owner, 2026-12-11: he often answers a reader by hand before the report
    // closes. If he already sent this reader anything since the report came in,
    // make no draft (a check that fails leaves the draft to be made).
    if (repliedSinceIso) {
      const after = Math.floor(Date.parse(repliedSinceIso) / 1000);
      const sq = encodeURIComponent(`in:sent to:${to.trim()} after:${after}`);
      const sent = await fetchImpl(`${MESSAGES_URL}?maxResults=1&q=${sq}`, { headers: { Authorization: `Bearer ${auth.token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const sentBody = await sent.json().catch(() => ({}));
      if (sent.ok && Array.isArray(sentBody.messages) && sentBody.messages.length) return { ok: false, reason: 'already-replied', alreadyReplied: true };
    }
    // Idempotent: a retry after a failed run must not stack a second draft.
    const q = encodeURIComponent(`to:${to.trim()} subject:"${String(subject || '').replace(/"/g, '')}"`);
    const found = await fetchImpl(`${DRAFTS_URL}?maxResults=5&q=${q}`, { headers: { Authorization: `Bearer ${auth.token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const foundBody = await found.json().catch(() => ({}));
    if (found.ok && Array.isArray(foundBody.drafts) && foundBody.drafts.length) return { ok: true, id: foundBody.drafts[0].id, existing: true };
    const res = await fetchImpl(DRAFTS_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { raw } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.id) return { ok: false, reason: `gmail-drafts-${res.status}` };
    return { ok: true, id: body.id };
  } catch (err) {
    return { ok: false, reason: String(err && err.message || err).slice(0, 120) };
  }
}

module.exports = { accessToken, buildRawMessage, encodeHeader, isPlainAddress, createGmailDraft, DRAFTS_URL, MESSAGES_URL, TOKEN_URL };
