/**
 * Every email to a feedback reader goes through here (BRO-7693).
 *
 * Owner rule, 2026-11-17: nothing is sent to a reader without the owner
 * checking the wording first. By default every reply is built as a DRAFT and
 * emailed to OWNER_EMAIL, with a prefilled mailto: link, for the owner to send
 * by hand. The one exception is a reply kind listed in FEEDBACK_AUTO_REPLY_KINDS
 * (comma separated, e.g. "missing-reviews"). That switch defaults to empty and
 * must stay empty until the owner approves the exact wording.
 *
 * Pure builders plus one sender that takes an injected transport, so the tests
 * can prove a draft never addresses the reader without touching the network.
 */

// Owner voice (BRO-9186, BRO-9302): sign "Tom", first name only, "I" never
// "we", no trademark sign. The rules and the checker live in reader-voice.js.
const { SIGNATURE, greeting: greetingFor, firstName } = require('./reader-voice');
const { READER_REPLY_CLOSING_LINE: CLOSING_LINE } = require('./reader-reply-closing');
const FROM = 'Tom at Broadway Scorecard <updates@broadwayscorecard.com>';
const DRAFT_FROM = 'Broadway Scorecard Drafts <updates@broadwayscorecard.com>';
const REPLY_KINDS_ENV = 'FEEDBACK_AUTO_REPLY_KINDS';

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseAutoKinds(env) {
  const raw = (env && env[REPLY_KINDS_ENV]) || '';
  return new Set(
    String(raw).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  );
}

/** 'auto' only when the kind is explicitly listed in FEEDBACK_AUTO_REPLY_KINDS. */
function decideReplyMode(kind, env = process.env) {
  if (!kind) return 'draft';
  return parseAutoKinds(env).has(String(kind).trim().toLowerCase()) ? 'auto' : 'draft';
}

/**
 * Plain-text reply for a reader.
 * @param {'fixed'|'reviews-added'|'show-added'|'acknowledged'|'praise'|'feature'|'content'} type
 * @param {string} [name] reader's first name
 * @param {string} [show] show title
 * @param {{url?: string}} [opts] url: live show page link (fixed, reviews-added)
 * @returns {{subject: string, text: string}}
 */
function buildReplyText(type, name, show, opts = {}) {
  const hi = greetingFor(name);
  const about = show ? ` about ${show}` : '';
  const link = opts.url ? `\n\nHere is the page: ${opts.url}` : '';
  let subject;
  let body;

  switch (type) {
    case 'fixed':
      subject = show ? `Re: ${show}` : 'Re: your feedback';
      body = `${hi}\n\nThanks so much for writing in${about}. You were right, and I've fixed it. It's live on the site now.${link}\n\nIt's just me running the site, so notes like yours really help.`;
      break;
    case 'reviews-added':
      subject = show ? `Re: ${show}` : 'Re: your request';
      body = `${hi}\n\nThanks for asking about${show ? ` ${show}` : ' that show'}. The reviews are on the site now.${link}\n\nIf anything still looks off, just reply and I'll take a look.`;
      break;
    case 'show-added':
      subject = show ? `Re: ${show}` : 'Re: your request';
      body = `${hi}\n\nThanks for asking about${show ? ` ${show}` : ' that show'}. The show is on the site now.${link}`;
      break;
    case 'praise':
      subject = firstName(name) ? `Thanks ${firstName(name)}!` : 'Thank you!';
      body = `${hi}\n\nThank you. Your kind words made my day. I’m glad the site is useful to you.`;
      break;
    case 'content':
      subject = show ? `Re: ${show}` : 'Re: your request';
      body = `${hi}\n\nThanks for writing in${about}. Requests like this are how I find gaps in the site, and I'll take a look at adding it.`;
      break;
    case 'request-done':
      subject = show ? `Re: ${show}` : 'Re: your request';
      body = `${hi}\n\nThanks for writing in${about}. What you asked for is on the site now.${link}\n\nIf anything still looks off, just reply and I'll take a look.`;
      break;
    case 'already-there':
      subject = show ? `Re: ${show}` : 'Re: your request';
      body = `${hi}\n\nThanks for writing in${about}. I checked, and it's on the site already.${link}\n\nIf you were after something else, just reply and I'll take a look.`;
      break;
    case 'checked':
      subject = show ? `Re: ${show}` : 'Re: your feedback';
      body = `${hi}\n\nThanks so much for writing in${about}. I looked into it and I'm leaving things as they are for now. If you think I've missed something, just reply and I'll look again.`;
      break;
    case 'feature':
      subject = firstName(name) ? `Thanks ${firstName(name)}!` : 'Thanks for the idea!';
      body = `${hi}\n\nThanks so much for sharing that idea. I've added it to my list. It really helps to hear what people want to see.`;
      break;
    default: // 'acknowledged'
      subject = show ? `Re: ${show}` : 'Re: your feedback';
      body = `${hi}\n\nThanks so much for writing in${about}. I really appreciate you taking the time to flag this, and I'll keep it in mind as I keep working on the site.`;
      break;
  }
  return { subject, text: `${body}\n\n${CLOSING_LINE}\n\n${SIGNATURE}` };
}

function plainTextToHtml(text) {
  return String(text)
    .split('\n')
    .map((line) => (line === '' ? '<br>' : `<p style="margin:0;">${escapeHtml(line)}</p>`))
    .join('\n');
}

/** Gmail-friendly link that opens a compose window with the reply prefilled. */
function buildMailtoLink(to, subject, text) {
  return `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`;
}

/**
 * The email the OWNER receives. Never addressed to the reader: reply_to is the
 * reader so a plain Reply also lands on the right person.
 * @param {{reader: {name?: string, email: string, show?: string}, reply: {subject: string, text: string}, originalMessage?: string}} p
 */
function buildOwnerDraftEmail({ reader, reply, originalMessage, gmail = null }) {
  const who = reader.name && reader.name !== 'Anonymous' ? reader.name : 'reader';
  const subject = `Draft reply: ${who}${reader.show ? ` (${reader.show})` : ''}`;
  const mailto = buildMailtoLink(reader.email, reply.subject, reply.text);
  // BRO-9302: when the reply is already a Gmail draft (in the thread with the
  // reader's Formspree message when found), say so and drop the mailto button.
  const inGmail = !!(gmail && gmail.ok);
  const lead = inGmail
    ? `A reply to ${reader.email} is waiting in your Gmail Drafts${gmail.threaded ? ', in the thread with their original message' : ''}. Nothing has been sent. Read it, edit if you like, and press Send.`
    : 'Nothing has been sent to the reader. Review the wording, then send it yourself.';
  const quoted = originalMessage
    ? String(originalMessage).split('\n').map((l) => `> ${l}`).join('\n')
    : '(no original message on file)';

  const text = [
    lead,
    '',
    `To: ${reader.email}`,
    `Subject: ${reply.subject}`,
    '',
    reply.text,
    ...(inGmail ? [] : ['', `Open as email: ${mailto}`]),
    '',
    'Their original message:',
    quoted,
  ].join('\n');

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#333;">
<p style="margin:0 0 12px 0;color:#666;">${escapeHtml(lead)}</p>
<p style="margin:0;"><strong>To:</strong> ${escapeHtml(reader.email)}</p>
<p style="margin:0 0 12px 0;"><strong>Subject:</strong> ${escapeHtml(reply.subject)}</p>
<div style="border-left:3px solid #ddd;padding-left:12px;margin:0 0 16px 0;">
${plainTextToHtml(reply.text)}
</div>
${inGmail ? '' : `<p style="margin:0 0 20px 0;"><a href="${escapeHtml(mailto)}" style="display:inline-block;padding:10px 16px;background:#222;color:#fff;border-radius:6px;text-decoration:none;">Open as email</a></p>`}
<p style="margin:0 0 4px 0;color:#666;">Their original message:</p>
<div style="color:#555;border-left:3px solid #eee;padding-left:12px;">
${plainTextToHtml(quoted.replace(/^> /gm, ''))}
</div>
</body></html>`;

  return { subject, html, text, mailto };
}

/**
 * Send a reply to a reader, or (default) a draft of it to the owner.
 *
 * @param {object} p
 * @param {string} [p.kind]   routing kind, e.g. 'missing-reviews'; only consulted for auto mode
 * @param {string} p.type     reply type for buildReplyText
 * @param {{name?: string, email?: string, show?: string}} p.reader
 * @param {string} [p.originalMessage]
 * @param {string} [p.url]    live show page link for the reply text
 * @param {object} [p.env]
 * @param {(payload: object) => Promise<any>} p.transport  posts one Resend email payload
 * @param {(p: {to: string, subject: string, text: string, repliedSinceIso: string|null, threadWithSubmission: boolean}) => Promise<object>} [p.gmailDraft]
 *   createGmailDraft: also puts the reply in the owner's Gmail Drafts, in the reader's Formspree thread (BRO-9302)
 * @param {string} [p.submittedAt] when the reader wrote in, to find that thread
 * @returns {Promise<{mode: 'auto'|'draft', sent: boolean, reason?: string, recipient?: 'reader'|'owner'}>}
 */
async function sendReplyOrDraft({ kind, type, reader, originalMessage, url, env = process.env, transport, gmailDraft = null, submittedAt = null, skipIfAnswered = true }) {
  if (!reader || !reader.email) return { mode: 'draft', sent: false, reason: 'no-reader-email' };
  const mode = decideReplyMode(kind, env);
  const reply = buildReplyText(type, reader.name, reader.show, { url });

  if (mode === 'auto') {
    await transport({
      from: FROM,
      reply_to: env.FEEDBACK_REPLY_TO || 'hi@broadwayscorecard.com',
      to: [reader.email],
      subject: reply.subject,
      html: `<!DOCTYPE html>\n<html><head><meta charset="utf-8"></head>\n<body style="margin:0;padding:24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#333;">\n${plainTextToHtml(reply.text)}\n</body></html>`,
      text: reply.text,
    });
    return { mode, sent: true, recipient: 'reader' };
  }

  const ownerEmail = env.OWNER_EMAIL;
  if (!ownerEmail) {
    // Never fall back to the reader: no owner address means no email at all.
    return { mode, sent: false, reason: 'no-owner-email' };
  }
  let gmail = null;
  if (gmailDraft) {
    gmail = await gmailDraft({ to: reader.email, subject: reply.subject, text: reply.text, repliedSinceIso: submittedAt, threadWithSubmission: true, skipIfAnswered }).catch((e) => ({ ok: false, reason: e.message }));
    // He already answered this reader in their thread: no draft, no email.
    if (gmail && gmail.alreadyReplied) return { mode, sent: false, reason: 'already-replied' };
    // A broken Gmail grant must show in the run log; the owner email then carries the reply text.
    if (gmail && !gmail.ok && gmail.reason !== 'disabled') console.log(`WARN: no Gmail draft for this reply (${gmail.reason})`);
  }
  const draft = buildOwnerDraftEmail({ reader, reply, originalMessage, gmail });
  await transport({
    from: DRAFT_FROM,
    reply_to: reader.email,
    to: [ownerEmail],
    subject: draft.subject,
    html: draft.html,
    text: draft.text,
  });
  return { mode, sent: true, recipient: 'owner' };
}

/** Default transport: one Resend email. Throws on a non-2xx. */
function makeResendTransport(resendKey) {
  const { postJSON } = require('./email-templates.js');
  return (payload) => postJSON('https://api.resend.com/emails', payload, { Authorization: `Bearer ${resendKey}` });
}

const DRAFTED_LABEL = 'reply-drafted';

/** Mark a GitHub issue so no second draft is sent for it. Returns true on success. */
function markReplyDrafted(issueNumber, { token, repo = 'thomaspryor/Broadwayscore' } = {}) {
  const n = parseInt(issueNumber, 10);
  if (!token || isNaN(n)) return Promise.resolve(false);
  const https = require('https');
  const data = JSON.stringify({ labels: [DRAFTED_LABEL] });
  return new Promise((resolve) => {
    const req = https.request(`https://api.github.com/repos/${repo}/issues/${n}/labels`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': 'broadwayscorecard-reply-drafts',
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300)); });
    req.setTimeout(30000, () => req.destroy());
    req.on('error', () => resolve(false));
    req.write(data);
    req.end();
  });
}

/**
 * Draft replies for show and review requests that went live. The caller
 * forces owner-only delivery. Sets entry.replyDraftedAt after delivery so a
 * re-run does not draft twice.
 *
 * @param {Array<{entry: object, url?: string}>} nowLive
 * @param {{lookupReader: (submissionId: string) => ({name?: string, email?: string, show?: string, message?: string}|null), transport: Function, env?: object, now?: () => string}} deps
 * @returns {Promise<Array<{key: string, status: 'drafted'|'skipped'|'failed', reason?: string}>>}
 */
async function draftLiveRequestReplies(nowLive, { lookupReader, transport, gmailDraft = null, env = process.env, now = () => new Date().toISOString() }) {
  const out = [];
  for (const r of nowLive || []) {
    const entry = r && r.entry;
    if (!entry || !['missing-reviews', 'missing-show'].includes(entry.kind)) continue;
    const key = entry.key || entry.submissionId || '?';
    if (entry.replyDraftedAt) { out.push({ key, status: 'skipped', reason: 'already-drafted' }); continue; }
    const stored = entry.submissionId ? lookupReader(entry.submissionId) : null;
    if (!stored || !stored.email) { out.push({ key, status: 'skipped', reason: 'no-reader-email' }); continue; }
    try {
      const res = await sendReplyOrDraft({
        kind: entry.kind,
        type: entry.kind === 'missing-show' ? 'show-added' : 'reviews-added',
        reader: { name: stored.name, email: stored.email, show: stored.show || entry.title },
        originalMessage: stored.message,
        url: r.url,
        env,
        transport,
        gmailDraft,
        submittedAt: entry.requestedAt || null,
        // The "it's live now" note follows the acknowledgement he may already
        // have sent from its draft; that answer must not suppress this one.
        skipIfAnswered: false,
      });
      if (!res.sent && res.reason === 'already-replied') {
        entry.replyDraftedAt = now();
        delete entry.replyDraftRetry;
        out.push({ key, status: 'skipped', reason: res.reason });
        continue;
      }
      if (!res.sent) {
        if (res.reason === 'no-owner-email') entry.replyDraftRetry = true;
        out.push({ key, status: 'skipped', reason: res.reason });
        continue;
      }
      entry.replyDraftedAt = now();
      delete entry.replyDraftRetry;
      out.push({ key, status: 'drafted' });
    } catch (err) {
      entry.replyDraftRetry = true; // verify-feedback-requests-live retries these next run
      out.push({ key, status: 'failed', reason: err.message });
    }
  }
  return out;
}

module.exports = {
  draftLiveRequestReplies,
  draftReviewsAddedReplies: (nowLive, deps) => draftLiveRequestReplies((nowLive || []).filter((r) => r && r.entry && r.entry.kind === 'missing-reviews'), deps),
  DRAFTED_LABEL,
  markReplyDrafted,
  REPLY_KINDS_ENV,
  decideReplyMode,
  buildReplyText,
  buildMailtoLink,
  buildOwnerDraftEmail,
  sendReplyOrDraft,
  makeResendTransport,
};
