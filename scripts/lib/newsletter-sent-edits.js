'use strict';
// newsletter-sent-edits.js: learn from the owner's edits (BRO-8561).
//
// WHY: every week the owner rewrites the AI subject line and opening paragraph
// in Resend before sending. Nothing recorded what was sent, so the subject
// writer never saw the owner's corrections and kept making the same choices.
//
// Flow:
//   1. generate.mjs records what IT wrote per issue in
//      data/newsletter-state.json: `subject` (final draft subject),
//      `ai.writerSubject` (what the writer produced before any owner edit it
//      picked up from the Resend draft), and `draftLede` (plain-text lede).
//   2. verify-sent-vs-state.mjs reads the SENT broadcast and stores
//      `sentSubject`, `sentLede`, `sentBroadcastId` on the same issue.
//   3. ownerEditPairs() turns the last ~8 issues per edition into
//      (draft -> sent) pairs; subject-writer.mjs shows the edited ones to the
//      writer as style examples, and the reconcile job prints the diff.
//
// Pure: no I/O. Tests: scripts/newsletter/sent-edits.test.mjs.

const crypto = require('crypto');

const LEDE_START = '<!-- LEDE_START -->';
const LEDE_END = '<!-- LEDE_END -->';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', mdash: '—', ndash: '–', hellip: '…' };

/** HTML fragment -> one line of plain text. */
function htmlToText(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(?:p|div|li|tr|td)>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (m, n) => { const c = Number(n); return c <= 0x10ffff ? String.fromCodePoint(c) : m; })
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => { const c = parseInt(n, 16); return c <= 0x10ffff ? String.fromCodePoint(c) : m; })
    .replace(/&([a-z]+);/gi, (m, n) => (Object.prototype.hasOwnProperty.call(ENTITIES, n.toLowerCase()) ? ENTITIES[n.toLowerCase()] : m))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Plain lede text as the generator holds it (may carry *emphasis* markers). */
function normalizeLede(text) {
  // Some lede paths already carry <em> tags; compare text, not markup.
  return htmlToText(String(text || '').replace(/[*_]([^*_\n]+)[*_]/g, '$1'));
}

// The primary lede paragraph div (generate.mjs renders it with this exact
// style). Used for HTML sent before the LEDE_START marker existed, or when the
// Resend editor dropped the comments.
const LEDE_DIV_RE = /<div style="font-size:14px;line-height:1\.55;color:#d1d5db;">([\s\S]*?)<\/div>/i;

/**
 * The opening paragraph of a sent newsletter, as plain text, or null.
 * 1. Between the LEDE_START / LEDE_END markers generate.mjs writes.
 * 2. Else the first lede-styled div above the body (BODY_SECTIONS_START, or
 *    the first section heading when that comment is gone).
 */
function extractSentLede(html) {
  const s = String(html || '');
  const a = s.indexOf(LEDE_START);
  if (a !== -1) {
    const b = s.indexOf(LEDE_END, a + LEDE_START.length);
    if (b !== -1) return htmlToText(s.slice(a + LEDE_START.length, b)) || null;
  }
  const bodyAt = s.indexOf('BODY_SECTIONS_START');
  const head = bodyAt === -1 ? s : s.slice(0, bodyAt);
  const m = head.match(LEDE_DIV_RE);
  return m ? (htmlToText(m[1]) || null) : null;
}

/** Stamp of the opening the generator put in a draft; generate.mjs writes it beside LEDE_START. */
const ledeStamp = (htmlOrText) => crypto.createHash('sha1').update(normalizeLede(htmlToText(htmlOrText))).digest('hex').slice(0, 12);

/**
 * What the owner retyped on an unsent draft. The draft carries its own record
 * of what the generator put there (the SUBJECT comment and the LEDE_STAMP), so
 * a ledger that missed a refresh can never make the generator's own words look
 * typed. Only a draft from before the stamp existed is compared with the
 * ledger's `draftLede`. The lede keeps italics as *markers*, the form
 * generate.mjs takes. null = untouched or unknown.
 */
function draftEdits(issue, broadcast) {
  const out = { subject: null, lede: null };
  if (!broadcast) return out;
  const html = String(broadcast.html || '');
  const typedSubject = String(broadcast.subject || '').trim();
  const madeSubject = (html.match(/<!-- SUBJECT: ([\s\S]*?) -->/) || [])[1] || (issue && issue.subject);
  if (typedSubject && madeSubject && typedSubject !== String(madeSubject).trim()) out.subject = typedSubject;
  const lede = extractSentLede(html);
  if (!lede) return out;
  const stamp = (html.match(/<!-- LEDE_STAMP:([0-9a-f]{12}) -->/) || [])[1];
  const untouched = stamp ? stamp === ledeStamp(lede)
    : !(issue && issue.draftLede) || normalizeLede(lede) === normalizeLede(issue.draftLede);
  // A title with its own * (F*cking) cannot carry markers.
  if (!untouched) out.lede = extractSentLede(html.replace(/<(em|i)\b[^>]*>([^*]*?)<\/\1>/gi, '*$2*'));
  return out;
}

/**
 * Record the sent copy on an issue entry in place. Returns true when anything
 * changed (so the caller knows to write the file).
 */
function recordSentCopy(issue, { subject, lede, broadcastId, sentAt } = {}) {
  if (!issue || typeof issue !== 'object') return false;
  let changed = false;
  const set = (k, v) => { if (v && issue[k] !== v) { issue[k] = v; changed = true; } };
  // Freeze the draft side once, at the first recording of this send. A later
  // regeneration of the week rewrites subject / ai / draftLede, and comparing
  // the send with THAT would credit the generator's own change to the owner.
  if (!issue.sentDraftSubject && !issue.sentSubject) {
    const d = draftOf(issue);
    set('sentDraftSubject', d.subject);
    set('sentDraftLede', d.lede);
  }
  set('sentSubject', subject ? String(subject).trim() : null);
  set('sentLede', lede ? String(lede).trim() : null);
  set('sentBroadcastId', broadcastId || null);
  set('sentAt', sentAt || null);
  return changed;
}

/** What the generator drafted for an issue: subject and plain lede. */
function draftOf(issue) {
  const ai = (issue && issue.ai) || {};
  return {
    subject: ai.writerSubject || ai.subject || (issue && issue.subject) || null,
    lede: normalizeLede((issue && (issue.writerLede || issue.draftLede)) || ai.lede || '') || null,
  };
}

const same = (a, b) => normalizeLede(a).toLowerCase() === normalizeLede(b).toLowerCase();

/**
 * Last `limit` sent issues for an edition, newest first, as
 * { weekStart, draftSubject, sentSubject, subjectEdited, draftLede, sentLede, ledeEdited }.
 * Only issues with a recorded sentSubject count.
 */
function ownerEditPairs(state, edition, limit = 8) {
  const issues = (state && Array.isArray(state.issues)) ? state.issues : [];
  return issues
    .filter((i) => i && i.sentSubject && (i.edition || 'broadway') === edition)
    .sort((a, b) => String(b.weekStart).localeCompare(String(a.weekStart)))
    .slice(0, limit)
    .map((i) => {
      const live = draftOf(i);
      const d = { subject: i.sentDraftSubject || live.subject, lede: i.sentDraftLede || live.lede };
      const sentLede = i.sentLede ? normalizeLede(i.sentLede) : null;
      return {
        weekStart: i.weekStart,
        draftSubject: d.subject,
        sentSubject: i.sentSubject,
        subjectEdited: !!(d.subject && !same(d.subject, i.sentSubject)),
        draftLede: d.lede,
        sentLede,
        // null = unknown (opening not captured from the sent email), never "unedited".
        ledeEdited: (d.lede && sentLede) ? !same(d.lede, sentLede) : null,
      };
    });
}

const clip = (t, n) => (t && t.length > n ? t.slice(0, n - 3) + '...' : t);

/**
 * Prompt block for the subject writer: the owner's edits as style examples.
 * Empty string when no recent issue was edited.
 */
function ownerEditsPromptBlock(pairs, { max = 6 } = {}) {
  const edited = (pairs || []).filter((p) => p.subjectEdited || p.ledeEdited).slice(0, max);
  if (!edited.length) return '';
  const rows = edited.map((p) => {
    const out = [`Week of ${p.weekStart}:`];
    if (p.subjectEdited) out.push(`  Draft subject: ${clip(p.draftSubject, 140)}`, `  Owner sent:    ${clip(p.sentSubject, 140)}`);
    if (p.ledeEdited) out.push(`  Draft opening: ${clip(p.draftLede, 420)}`, `  Owner sent:    ${clip(p.sentLede, 420)}`);
    return out.join('\n');
  });
  return `\nThe owner edited these recent drafts by hand before sending. Learn the owner's taste from the changes (length, word choice, what leads, what was cut) and write the way the owner would have sent it. They are about other weeks: never copy their shows, numbers or facts; only the facts below are true for this issue. The rules above still apply to every candidate: where an owner edit breaks one of them, follow the rule.\n${rows.join('\n')}\n`;
}

/** Human-readable draft-vs-sent report for the reconcile job log / step summary. */
function editDiffReport(pairs, edition) {
  const list = pairs || [];
  if (!list.length) return `[${edition}] no sent issues with recorded copy yet.`;
  const nSubj = list.filter((p) => p.subjectEdited).length;
  const nLede = list.filter((p) => p.ledeEdited).length;
  const nUnknown = list.filter((p) => p.ledeEdited === null).length;
  const lines = [`[${edition}] owner edits over the last ${list.length} sent issue(s): subject edited ${nSubj}, opening edited ${nLede}${nUnknown ? `, opening not captured ${nUnknown}` : ''}.`];
  for (const p of list) {
    if (p.ledeEdited === null) lines.push(`  ${p.weekStart}: opening not captured (draft or sent text missing).`);
    if (!p.subjectEdited && !p.ledeEdited) { if (p.ledeEdited !== null) lines.push(`  ${p.weekStart}: sent as drafted.`); continue; }
    if (p.subjectEdited) lines.push(`  ${p.weekStart} subject: "${p.draftSubject}" -> "${p.sentSubject}"`);
    if (p.ledeEdited) lines.push(`  ${p.weekStart} opening:\n    draft: ${p.draftLede}\n    sent:  ${p.sentLede}`);
  }
  return lines.join('\n');
}

// Fields verify-sent-vs-state.mjs writes after a send. generate.mjs carries
// them over when it rebuilds an issue entry, so a late regeneration of a sent
// week never erases what was sent.
// Also read by scripts/lib/merge-newsletter-state.js, which keeps them when it
// picks one side's copy of an issue.
const SENT_FIELDS = ['sentSubject', 'sentLede', 'sentBroadcastId', 'sentAt', 'sentDraftSubject', 'sentDraftLede'];
// Also carried across a rebuild or ledger merge: the owner's wording for an
// unsent draft (BRO-9699, scripts/lib/newsletter-owner-wording.js). When both
// sides hold one, the newer (updatedAt) wins, so a racing older copy can never
// bring back words the owner replaced or cleared.
const { newerOwnerWording } = require('./newsletter-owner-wording.js');
function carrySentFields(from, to) {
  if (!from || !to) return to;
  for (const k of SENT_FIELDS) if (from[k] != null && to[k] == null) to[k] = from[k];
  const ow = newerOwnerWording(to.ownerWording, from.ownerWording);
  if (ow) to.ownerWording = ow;
  return to;
}

module.exports = {
  draftEdits,
  ledeStamp,
  LEDE_START, LEDE_END, SENT_FIELDS,
  htmlToText, normalizeLede, extractSentLede, recordSentCopy, draftOf,
  ownerEditPairs, ownerEditsPromptBlock, editDiffReport, carrySentFields,
};
