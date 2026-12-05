/**
 * recheck-stamp.js — the RECHECK-AFTER stamp parser, shared by the nightly
 * acceptance recheck (autonomous-recheck-core.js) and the daily stuck-work
 * check (stuck-work.js).
 *
 * Deliberately a zero-dependency leaf: stuck-work.js runs inside the daily
 * health digest, and requiring autonomous-recheck-core.js from there would
 * drag in verify-gate.js → autonomous-verify-cmd.js / autonomous-triage-core.js,
 * which reads and JSON-parses a schema file from disk at module load — a
 * load-time failure in that chain would silently degrade the digest's
 * stuck-work section.
 */

'use strict';

// park-marker.js is also a zero-dependency leaf (no requires of its own), so
// this stays cheap to load from the digest's path.
const { PARK_MARKER_RE } = require('./park-marker');

// `RECHECK-AFTER: 2026-08-08` — case-insensitive, date-only (parsed as
// midnight UTC, i.e. the START of that day: the recheck becomes due the
// instant that UTC day begins, not at its end — a deferred-effect claim like
// "7-day spend streak" names the day its OWN window already closes on).
//
// The colon is OPTIONAL (fixed 2026-08-14). Live cards are stamped
// `RECHECK-AFTER 2026-08-24` without one — sessions type the stamp by hand at
// wrap-up — and those failed the match outright, which is the silent-drop
// failure this whole file exists to prevent: a card that plainly carries a
// stamp was treated as carrying none.
//
// Widened DELIBERATELY narrowly, not to "anything near the word". What
// follows the keyword must be a colon and/or blanks and then, immediately, a
// full ISO date: no other token may intervene. That is what keeps prose about
// the mechanism from matching — "RECHECK-AFTER stamps landed 2026-08-24" has
// a word between the keyword and the date and is NOT a stamp, while
// "RECHECK-AFTER 2026-08-24" is. The colon-less branch allows blanks only
// (`[ \t]+`), never `\s`: `\s` crosses newlines, so a card ending in a bare
// "RECHECK-AFTER" heading would swallow an unrelated date from the next line.
// The colon branch keeps the original `\s*` verbatim, so this is a strict
// superset of what matched before — no previously-matching card can stop
// matching.
//
// Writes stay canonical regardless: hoistRecheckAfterStamp (below) re-emits
// every stamp it finds in the canonical `RECHECK-AFTER: <date>` form at the
// head of the text, so a colon-less stamp normalises the next time the card
// is written through notion-brain.
const RECHECK_AFTER_RE = /RECHECK-AFTER(?::\s*|[ \t]+)(\d{4}-\d{2}-\d{2})/i;

function parseRecheckAfter(text) {
  const m = RECHECK_AFTER_RE.exec(String(text || ''));
  if (!m) return null;
  const t = Date.parse(`${m[1]}T00:00:00Z`);
  return Number.isFinite(t) ? t : null;
}

/**
 * Stamp for a whole card, scanning fields in precedence order:
 * comments (newest → oldest) → notes → outcome → name.
 *
 * Comments win over notes/outcome/name when present (BRO-3373): a Linear
 * issue's description is rarely touched again after filing, so a session
 * pausing a card writes RECHECK-AFTER into the wrap-up comment posted via
 * `linear-session.js report`, not the description. Re-pausing the same card
 * later re-posts a fresh stamp in a NEW comment rather than editing the old
 * one, so the comments array (expected oldest-first, matching
 * linear-dispatch.js's sortedCommentBodies contract) is scanned newest-first
 * and the first match wins — the latest re-stamp supersedes an earlier one,
 * the same "newest correction wins" contract evaluateVerifiability already
 * uses for acceptance commands (verify-gate.js, BRO-2796).
 *
 * Purely additive: card.comments is undefined for every existing Notion
 * caller (notion-brain cards have no such field), so this is a no-op for
 * every caller that predates BRO-3373 — notes → outcome → name precedence
 * among those fields is unchanged. Notes wins over outcome/name because it
 * is the author-controlled acceptance-criteria field the recheck reads;
 * Outcome is prepend-ordered at wrap-up so its FIRST match is the newest
 * stamp; the title is a cheap last-resort some cards use.
 * @param {{notes?:string,outcome?:string,name?:string,comments?:string[]}|null} card
 * @returns {number|null} ms since epoch (midnight UTC of the stamped day), or null
 */
function parseRecheckAfterFromCard(card) {
  if (!card) return null;
  if (Array.isArray(card.comments)) {
    for (let i = card.comments.length - 1; i >= 0; i--) {
      const t = parseRecheckAfter(card.comments[i]);
      if (t != null) return t;
    }
  }
  for (const field of [card.notes, card.outcome, card.name]) {
    const t = parseRecheckAfter(field);
    if (t != null) return t;
  }
  return null;
}

/**
 * Ensure a RECHECK-AFTER stamp present anywhere in `text` also appears at
 * the very front. notion-brain's Outcome property is truncated to a preview
 * (see notion-brain.js PROP_CHUNK) before it's stored — content past that
 * cut lives only in the page body, which stuck-work.js's classifier never
 * reads. A stamp written mid-paragraph or at the tail of a long wrap-up
 * outcome silently falls past that cut, so the daily digest can never see
 * it even though the card plainly has one (task #802: 5 of 6 stuck P0/P1
 * cards had exactly this bug). Call this on the final text right before
 * building the property value. Duplicating the stamp at the head is
 * harmless — a preview convenience; the original text is preserved after.
 *
 * Never hoists past an existing head `## Parked <date>` marker (park-marker.js):
 * that marker's whole contract is being the literal first bytes of Outcome —
 * classifyStuckCards checks it before ever looking for a stamp, and a stamp
 * pushed in front of it would silently break the Parked exemption (a card
 * parked via tab-close would misclassify as awaiting-recheck or critical
 * instead of parked). A parked card's own Outcome is always short (see
 * formatParkOutcome), so there's no legitimate need to hoist a stamp onto it.
 * @param {string} text
 * @returns {string}
 */
function hoistRecheckAfterStamp(text) {
  const s = String(text || '');
  if (PARK_MARKER_RE.test(s)) return s;
  const m = RECHECK_AFTER_RE.exec(s);
  if (!m) return s;
  // "already at the head" means already at the head IN CANONICAL FORM. A
  // colon-less head stamp (`RECHECK-AFTER 2026-08-24`, which live cards do
  // carry) is parseable but not canonical, so it still gets a canonical copy
  // prepended — that is how the colon-less form self-heals on the next write
  // instead of persisting forever. Idempotent: the next call sees the
  // canonical head and returns unchanged.
  const canonicalHead = `RECHECK-AFTER: ${m[1]}`;
  if (m.index === 0 && s.startsWith(canonicalHead)) return s;
  return `${canonicalHead}\n\n${s}`;
}

/**
 * BRO-8495: true when `text` still waits on a RECHECK-AFTER stamp at `nowMs`:
 * some stamp is dated after now, or a stamp keyword (either spelling, "RECHECK
 * AFTER" or "RECHECK-AFTER") is not followed by a date this parser can read
 * (fail closed). False when every stamp is due (dated on or before now; the
 * stamp is midnight UTC of its day, the same "due" rule as cloud-worker-pick)
 * or there is none. A card returned to Todo keeps its old stamp in the notes;
 * that stamp is history, not a wait.
 */
function recheckStampStillWaits(text, nowMs) {
  const s = String(text || '');
  // A stamp is the keyword with a colon (what ASYNC_WAIT_RES has always matched) or a
  // colon-less dated stamp. Prose naming the mechanism ("the RECHECK-AFTER rule") is neither.
  const KEYWORD_RE = /RECHECK[- ]AFTER(?:\s*:|[ \t]+\d{4}-\d{2}-\d{2})/gi;
  // The date must belong to THIS keyword (anchored, same grammar as RECHECK_AFTER_RE), so an
  // unreadable stamp cannot borrow the date of the next one (ship-check, Codex). The space
  // spelling "RECHECK AFTER" never matches here, so it fails closed as an unreadable stamp.
  const OWN_DATE_RE = new RegExp(`^(?:${RECHECK_AFTER_RE.source})`, 'i');
  let m;
  while ((m = KEYWORD_RE.exec(s)) !== null) {
    const own = OWN_DATE_RE.exec(s.slice(m.index));
    const t = own ? Date.parse(`${own[1]}T00:00:00Z`) : NaN;
    if (!Number.isFinite(t) || t > nowMs) return true;
  }
  return false;
}

/**
 * BRO-8797: the text block that carries the card's newest stamp, chosen with
 * exactly parseRecheckAfterFromCard's precedence (comments newest first, then
 * notes, outcome, name), so the level classifier reads the same block the date
 * came from. '' when the card has no stamp.
 */
function recheckStampBlockFromCard(card) {
  if (!card) return '';
  if (Array.isArray(card.comments)) {
    for (let i = card.comments.length - 1; i >= 0; i--) {
      if (parseRecheckAfter(card.comments[i]) != null) return String(card.comments[i]);
    }
  }
  for (const field of [card.notes, card.outcome, card.name]) {
    if (parseRecheckAfter(field) != null) return String(field);
  }
  return '';
}

// BRO-8797: an explicit level written on the stamp line, e.g.
// `RECHECK-AFTER: 2026-12-10 LEVEL: L2` (L1 close now, L2 next real run of a
// named workflow, L3 live event). Same line only, so prose elsewhere never counts.
// Bound to the FIRST stamp in the text, the one parseRecheckAfter takes the date from, so a
// level on an older stamp later in the same block never applies to the newer date (ship-check).
const RECHECK_LEVEL_RE = /^[^\n]*?\bLEVEL:[ \t]*(L[123])\b/i;
function parseRecheckLevel(text) {
  const s = String(text || '');
  const stamp = RECHECK_AFTER_RE.exec(s);
  if (!stamp) return null;
  const m = RECHECK_LEVEL_RE.exec(s.slice(stamp.index + stamp[0].length));
  return m ? m[1].toUpperCase() : null;
}

// The nightly recheck's handoff comment opens with this. It lives here (a leaf module) so the picker
// can recognise it without loading autonomous-recheck-core.js and its schema read (BRO-8496).
const RECHECK_HANDOFF_MARKER = '<!-- recheck-handoff -->';

module.exports = { recheckStampBlockFromCard, parseRecheckLevel, RECHECK_HANDOFF_MARKER, RECHECK_AFTER_RE, parseRecheckAfter, parseRecheckAfterFromCard, hoistRecheckAfterStamp, recheckStampStillWaits };
