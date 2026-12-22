'use strict';
/**
 * owner-email-send.js (BRO-8688): one transactional send to the owner with an
 * Idempotency-Key, transient-error retry, and a hard failure when Resend
 * returns no email id (so a run's conclusion means "accepted by Resend").
 * Transactional only, never a broadcast send (CLAUDE.md rule 17).
 */
const { postJSON } = require('./email-templates');
const { buildIdempotencyKey, sendWithRetry } = require('./resend-send-retry');

// BRO-9530: every caller names its own sender. A shared default ("BWSC Growth") made the daily
// inbox check and the weekly scraper-cost email arrive as "growth" mail (Tom, Dec 17 2026).
const FROM_ADDRESS = 'updates@broadwayscorecard.com';
const fromHeader = (name) => {
  const n = String(name || '').trim();
  if (!n || /[<>@"\r\n]/.test(n)) throw new Error('fromName is required: the sender name Tom sees for this email (for example "BWSC Inbox Check")');
  return `${n} <${FROM_ADDRESS}>`;
};

async function sendOwnerEmail({ fromName, subject, html, attachments = [], to, keyPrefix, weekKey, payloadHash = '', apiKey = process.env.RESEND_API_KEY, post = postJSON, retryOpts = {} }) {
  const from = fromHeader(fromName);
  if (!apiKey) throw new Error('RESEND_API_KEY not set');
  if (!to || /[,;\s]/.test(to)) throw new Error('exactly one recipient address is required');
  const key = buildIdempotencyKey(keyPrefix, weekKey, to, payloadHash);
  const res = await sendWithRetry(
    () => post('https://api.resend.com/emails', { from, to: [to], subject, html, attachments }, { Authorization: `Bearer ${apiKey}`, 'Idempotency-Key': key }),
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
async function findEarlierSend({ subjectNeedle, to, sinceMs = 0, startsWith = false, apiKey = process.env.RESEND_API_KEY, fetchFn = fetch }) {
  try {
    const res = await fetchFn('https://api.resend.com/emails?limit=100', { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const list = (await res.json()).data || [];
    const bad = new Set(['bounced', 'failed', 'canceled', 'suppressed']);
    const hit = list.find((e) => (startsWith ? String(e.subject || '').startsWith(subjectNeedle) : String(e.subject || '').includes(subjectNeedle)) && (!sinceMs || Date.parse(e.created_at) >= sinceMs) && (e.to || []).map((t) => String(t).toLowerCase()).includes(String(to).toLowerCase()) && !bad.has(e.last_event));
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

module.exports = { sendOwnerEmail, findEarlierSend, getEmailStatus, fromHeader, FROM_ADDRESS };
