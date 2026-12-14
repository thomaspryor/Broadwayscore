'use strict';
/**
 * owner-email-send.js (BRO-8688): one transactional send to the owner with an
 * Idempotency-Key, transient-error retry, and a hard failure when Resend
 * returns no email id (so a run's conclusion means "accepted by Resend").
 * Transactional only, never a broadcast send (CLAUDE.md rule 17).
 */
const { postJSON } = require('./email-templates');
const { buildIdempotencyKey, sendWithRetry } = require('./resend-send-retry');
const { plainOwnerHtml } = require('./owner-plain-email.js'); // owner emails look like plain text (2026-12-14)

const FROM = 'BWSC Growth <updates@broadwayscorecard.com>';

async function sendOwnerEmail({ subject, html, attachments = [], to, keyPrefix, weekKey, payloadHash = '', apiKey = process.env.RESEND_API_KEY, post = postJSON, retryOpts = {} }) {
  if (!apiKey) throw new Error('RESEND_API_KEY not set');
  if (!to || /[,;\s]/.test(to)) throw new Error('exactly one recipient address is required');
  const key = buildIdempotencyKey(keyPrefix, weekKey, to, payloadHash);
  const res = await sendWithRetry(
    () => post('https://api.resend.com/emails', { from: FROM, to: [to], subject, html: plainOwnerHtml(html), attachments }, { Authorization: `Bearer ${apiKey}`, 'Idempotency-Key': key }),
    retryOpts,
  );
  if (!res || !res.id) throw new Error(`Resend did not return an email id (${JSON.stringify(res).slice(0, 200)})`);
  return { id: res.id, key };
}

/**
 * Per-week send ledger without new state: Resend's own email list. Resend dedupes
 * an Idempotency-Key for only 24h, so a re-dispatch days later would mail a second
 * copy. Returns the earlier email { id, last_event } or null (also null when the
 * lookup fails, in which case the caller proceeds and the 24h key still guards).
 */
async function findEarlierSend({ subjectNeedle, to, apiKey = process.env.RESEND_API_KEY, fetchFn = fetch }) {
  try {
    const res = await fetchFn('https://api.resend.com/emails?limit=100', { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const list = (await res.json()).data || [];
    const bad = new Set(['bounced', 'failed', 'canceled', 'suppressed']);
    const hit = list.find((e) => String(e.subject || '').includes(subjectNeedle) && (e.to || []).map((t) => String(t).toLowerCase()).includes(String(to).toLowerCase()) && !bad.has(e.last_event));
    return hit ? { id: hit.id, last_event: hit.last_event } : null;
  } catch { return null; }
}

/** Delivery status of one email (best effort): the last_event string or null. */
async function getEmailStatus(id, { apiKey = process.env.RESEND_API_KEY, fetchFn = fetch } = {}) {
  try {
    const res = await fetchFn(`https://api.resend.com/emails/${id}`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15000) });
    return (await res.json()).last_event || null;
  } catch { return null; }
}

module.exports = { sendOwnerEmail, findEarlierSend, getEmailStatus, FROM };
