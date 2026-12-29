'use strict';
// Owner wording for an unsent weekly newsletter draft (BRO-9699).
//
// Tom asks for one-line changes to an unsent draft ("change the subject to X",
// "reword the intro"). Before this, each one meant editing
// data/newsletter-state.json by hand, landing it (~25-30 min) and dispatching
// newsletter-draft-refresh.yml. Now newsletter-draft-refresh.yml takes the new
// words as dispatch inputs, set-owner-wording.mjs stores them on the issue as
// `ownerWording`, and generate.mjs puts them in the draft on that run AND on
// every later run for the same issue (Sunday refresh, recovery, local
// refresh-drafts.sh), so a refresh never brings the old wording back.
//
// Shape on the issue entry (data/newsletter-state.json issues[]):
//   ownerWording: { subject?, preheader?, lede?, pending?: ['subject', ...], cleared?: [...], updatedAt }
// `pending` lists fields set by a wording run whose draft PATCH has not
// succeeded yet (set-owner-wording.mjs --applied clears it after the PATCH).
// A pending subject beats a subject Tom typed into the Resend draft himself
// (it is the newer ask); once applied, a later Resend hand edit wins and
// replaces ours. Pending is cleared only after the PATCH, never by generate.mjs,
// because pre-send-check.mjs can re-run generate.mjs before the PATCH and that
// second run must still see the request as the newer one.
//
// Pure functions only. The CLI is scripts/newsletter/set-owner-wording.mjs;
// generate.mjs calls resolveOwnerWording().

const FIELDS = ['subject', 'preheader', 'lede'];
const CLEAR = '(clear)';
const LIMITS = { subject: 150, preheader: 250, lede: 1500 };

const issueEdition = (i) => (i && i.edition) || 'broadway';

function findIssue(state, weekStart, edition) {
  const list = (state && Array.isArray(state.issues)) ? state.issues : [];
  return list.find((i) => i && i.weekStart === weekStart && issueEdition(i) === edition) || null;
}

// Clean and check one requested value. Returns {} | { value } | { clear: true } | { error }.
function cleanField(field, raw) {
  if (raw == null) return {};
  let v = String(raw).replace(/\r\n?/g, '\n').trim();
  if (!v) return {};
  if (v === CLEAR) return { clear: true };
  // All three render as one line / one paragraph.
  v = v.replace(/\s*\n\s*/g, ' ').replace(/ {2,}/g, ' ');
  if (/[<>]/.test(v)) return { error: `${field} has a < or > character, which would be read as HTML in the email` };
  if (/[\u2014\u2013]/.test(v)) return { error: `${field} has a long dash; use a comma, period or parentheses (reader-facing text has no dashes)` };
  if (field === 'subject' && /^scorecard weekly:/i.test(v)) return { error: 'subject uses the banned "Scorecard Weekly:" prefix' };
  if (v.length > LIMITS[field]) return { error: `${field} is ${v.length} characters (limit ${LIMITS[field]})` };
  return { value: v };
}

// Apply a wording request to the issue entry in `state` (mutates it).
// Throws with a plain message on a bad request or a missing issue.
// Returns { issue, changed: [...fields], cleared: [...fields] }.
function setOwnerWording(state, req, nowIso) {
  const { weekStart, edition } = req || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(weekStart || ''))) throw new Error(`weekStart must be YYYY-MM-DD (got "${weekStart}")`);
  if (!['broadway', 'west-end'].includes(edition)) throw new Error(`edition must be broadway or west-end (got "${edition}")`);
  const errors = [];
  const sets = {};
  const clears = [];
  for (const f of FIELDS) {
    const r = cleanField(f, req[f]);
    if (r.error) errors.push(r.error);
    else if (r.clear) clears.push(f);
    else if (r.value != null) sets[f] = r.value;
  }
  if (errors.length) throw new Error(errors.join('; '));
  if (!Object.keys(sets).length && !clears.length) throw new Error('nothing to change: give a subject, preheader or lede');
  const issue = findIssue(state, weekStart, edition);
  if (!issue) throw new Error(`no ${edition} issue for ${weekStart} in the newsletter ledger (has the draft been generated?)`);
  const ow = { ...(issue.ownerWording || {}) };
  const pending = new Set(Array.isArray(ow.pending) ? ow.pending : []);
  for (const [f, v] of Object.entries(sets)) { ow[f] = v; pending.add(f); }
  // `cleared` until the PATCH: the draft still shows the old words, and they
  // must not be read back as something Tom just typed.
  const cleared = new Set(Array.isArray(ow.cleared) ? ow.cleared : []);
  for (const f of Object.keys(sets)) cleared.delete(f);
  for (const f of clears) { delete ow[f]; pending.delete(f); cleared.add(f); }
  ow.cleared = FIELDS.filter((f) => cleared.has(f));
  if (!ow.cleared.length) delete ow.cleared;
  ow.pending = FIELDS.filter((f) => pending.has(f));
  if (!ow.pending.length) delete ow.pending;
  ow.updatedAt = nowIso || new Date().toISOString();
  // Kept as an object even when every field is cleared: the ledger merge
  // (carrySentFields) carries ownerWording across only when the other side
  // has none, so an empty object stops a clear being undone by a merge.
  issue.ownerWording = ow;
  return { issue, changed: Object.keys(sets), cleared: clears };
}

// What the draft should say, given this run's own words (`current`) and the
// issue's stored ownerWording. `resendSubject` is a subject Tom typed into the
// Resend draft himself (generate.mjs ownerDraftEdits), or null; `resendLede` is
// the same for the opening paragraph.
// Returns { subject, preheader, lede, used, next }: `next` is the ownerWording
// to store back (with Tom's own Resend edits in it), or
// undefined when the issue had none.
function resolveOwnerWording(ownerWording, current, resendSubject, nowIso, resendLede = null) {
  const out = { subject: current.subject, preheader: current.preheader, lede: current.lede, used: {} };
  const stored = ownerWording && typeof ownerWording === 'object' ? ownerWording : null;
  if (!stored && !resendSubject && !resendLede) return { ...out, next: undefined };
  const ow = { ...stored };
  const pending = new Set(Array.isArray(ow.pending) ? ow.pending : []);
  // Words Tom typed into the Resend draft himself win over ours unless a newer
  // request is still pending, and are stored, so every later refresh keeps them
  // (2026-12-29: a refresh kept his subject but put the old opening back).
  for (const [f, typed] of [['subject', resendSubject], ['lede', resendLede]]) {
    if (!typed || pending.has(f) || (ow.cleared || []).includes(f) || typed === ow[f]) continue;
    ow[f] = typed;
    // A preview line written for the old opening no longer fits a new one.
    if (f === 'lede' && !pending.has('preheader')) delete ow.preheader;
    // Newer stamp, so a racing older copy loses the ledger merge.
    ow.updatedAt = nowIso || new Date().toISOString();
  }
  if (ow.subject) { out.subject = ow.subject; out.used.subject = true; }
  if (ow.lede) { out.lede = ow.lede; out.used.lede = true; }
  // The inbox preview must match the opening: with a new opening and no
  // preview line of the owner's own, preview its first two sentences (the
  // same rule LEDE_OVERRIDE uses in generate.mjs).
  if (ow.preheader) { out.preheader = ow.preheader; out.used.preheader = true; }
  else if (ow.lede) { out.preheader = preheaderFromLede(ow.lede); out.used.preheader = true; out.derivedPreheader = true; }
  return { ...out, next: ow };
}

function preheaderFromLede(lede) {
  return String(lede || '').split(/(?<=[.!?])\s+/).slice(0, 2).join(' ').replace(/[*_]/g, '');
}

// Newer of two stored ownerWording objects (by updatedAt); either may be absent.
// Used by the ledger merge so an older copy can never overwrite a newer edit.
function newerOwnerWording(a, b) {
  if (!a) return b;
  if (!b) return a;
  return String(b.updatedAt || '') > String(a.updatedAt || '') ? b : a;
}

// After the draft PATCH succeeded: the request is no longer newer than the
// draft. Returns true when something changed.
function markOwnerWordingApplied(state, weekStart, edition) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(weekStart || ''))) throw new Error(`weekStart must be YYYY-MM-DD (got "${weekStart}")`);
  if (!['broadway', 'west-end'].includes(edition)) throw new Error(`edition must be broadway or west-end (got "${edition}")`);
  const issue = findIssue(state, weekStart, edition);
  if (!issue) throw new Error(`no ${edition} issue for ${weekStart} in the newsletter ledger`);
  if (!issue || !issue.ownerWording || !(issue.ownerWording.pending || issue.ownerWording.cleared)) return false;
  delete issue.ownerWording.pending;
  delete issue.ownerWording.cleared;
  return true;
}

module.exports = { FIELDS, CLEAR, LIMITS, findIssue, cleanField, setOwnerWording, resolveOwnerWording, markOwnerWordingApplied, preheaderFromLede, newerOwnerWording };
