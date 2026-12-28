'use strict';
/**
 * alert-flap-close.js (BRO-8774): a rolling alert card that already came back after a close
 * may not be closed again until the alert has been quiet for 48 hours.
 *
 * 32 of the 49 Done cards reopened after 2026-12-14 were alert cards: closed the day the
 * condition cleared, then reopened by the filer (linear-issue-create.js applyConditionKey)
 * when it fired again, always within 3 days. Replayed on the 774 Done closes since 12-14,
 * this rule refuses 21 closes and 13 of those 21 did come back.
 *
 * Reads only the filer's own notes, whose timestamp is in the text. Pure.
 * Off switch: ALERT_FLAP_CLOSE_GATE=off (or advisory) in the closer's environment. CI
 * closers do not forward a repo variable for it: to turn it off everywhere, revert.
 */

const QUIET_HOURS = 48;
const VERDICT = 'alert-came-back';
const NOTE_RE = /^Filed again on (\d{4}-\d{2}-\d{2}T\d{2}:\d{2})Z/;
// Only the filer's reopen note carries this: an open card that merely fires again does not.
const CAME_BACK_RE = /came back \(ALERT-KEY: /;
const HOUR = 3600_000;

/**
 * @param {string[]} comments  comment bodies, any order
 * @returns {null | { lastMs: number, recheckDay: string }} null = closing is fine
 */
function flapHold(comments, nowMs = Date.now()) {
  let flapped = false;
  let lastMs = -Infinity;
  for (const body of comments || []) {
    const text = String(body || '').trimStart();
    const m = NOTE_RE.exec(text);
    if (!m) continue;
    // First line only: the rest of the note is the filer's copy of the alert text.
    if (CAME_BACK_RE.test(text.split('\n')[0])) flapped = true;
    const at = Date.parse(`${m[1]}:00Z`);
    if (Number.isFinite(at)) lastMs = Math.max(lastMs, at);
  }
  const clearAt = lastMs + QUIET_HOURS * HOUR;
  if (!flapped || !(nowMs < clearAt)) return null;
  // A stamp means midnight UTC at the start of its day, so round UP: the nightly
  // re-check must not come due inside the quiet window.
  const day = 24 * HOUR;
  return { lastMs, recheckDay: new Date(Math.ceil(clearAt / day) * day).toISOString().slice(0, 10) };
}

/** The refusal text. It carries lines that pass the pause gates as written. */
function flapMessage(hold) {
  return [
    `this alert card has come back after being closed, and it last fired ${new Date(hold.lastMs).toISOString().slice(0, 16)}Z, under ${QUIET_HOURS}h ago. `
    + 'A close now is likely to be reopened.',
    'Pause it instead, keeping its VERIFY line, with these two lines in the report:',
    `RECHECK-AFTER: ${hold.recheckDay}`,
    `PROVE-NOW-BLOCKED: waiting on the ${QUIET_HOURS}h quiet window after the last alert`,
  ].join('\n');
}

/** @returns {null | { message: string, blocking: boolean, recheckDay: string }} */
function flapCloseCheck({ existingComments = [], commentText = '', nowMs = Date.now(), env = process.env } = {}) {
  const mode = String(env.ALERT_FLAP_CLOSE_GATE || '').trim().toLowerCase();
  if (mode === 'off') return null;
  const hold = flapHold([...(existingComments || []), commentText], nowMs);
  return hold ? { message: flapMessage(hold), blocking: mode !== 'advisory', recheckDay: hold.recheckDay } : null;
}

/** True when a CLI's refusal output is this rule's: automated closers wait, they do not count it as a fault. */
const isFlapRefusal = (output) => String(output || '').includes(`REFUSED (${VERDICT})`);

module.exports = { QUIET_HOURS, VERDICT, flapHold, flapMessage, flapCloseCheck, isFlapRefusal };
