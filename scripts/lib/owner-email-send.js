'use strict';
/**
 * owner-email-send.js (BRO-8688): one transactional send to the owner with an
 * Idempotency-Key, transient-error retry, and a hard failure when Resend
 * returns no email id (so a run's conclusion means "accepted by Resend").
 * Transactional only, never a broadcast send (CLAUDE.md rule 17).
 */
const { postJSON } = require('./email-templates');
const { buildIdempotencyKey, sendWithRetry } = require('./resend-send-retry');

const FROM = 'BWSC Growth <updates@broadwayscorecard.com>';

async function sendOwnerEmail({ subject, html, attachments = [], to, keyPrefix, weekKey, payloadHash = '', apiKey = process.env.RESEND_API_KEY, post = postJSON, retryOpts = {} }) {
  if (!apiKey) throw new Error('RESEND_API_KEY not set');
  if (!to || /[,;\s]/.test(to)) throw new Error('exactly one recipient address is required');
  const key = buildIdempotencyKey(keyPrefix, weekKey, to, payloadHash);
  const res = await sendWithRetry(
    () => post('https://api.resend.com/emails', { from: FROM, to: [to], subject, html, attachments }, { Authorization: `Bearer ${apiKey}`, 'Idempotency-Key': key }),
    retryOpts,
  );
  if (!res || !res.id) throw new Error(`Resend did not return an email id (${JSON.stringify(res).slice(0, 200)})`);
  return { id: res.id, key };
}

module.exports = { sendOwnerEmail, FROM };
