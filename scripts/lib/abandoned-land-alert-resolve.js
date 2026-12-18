'use strict';
// BRO-9066 / BRO-9201: "Landing blocked: <gate> red on land/<ref>" alerts
// (key land:<ref>) resolve only when that ref lands. A ref that is deleted, or
// left behind after its work landed through a -v2 ref, never lands, so the
// alert stayed open for its 168h window and kept the morning-digest card
// Paused for a week with nothing left to fix (57 open land alerts on
// 2026-12-18, most of them gone refs or refs whose card was already Done).
// decideLandAlert() is pure; resolve-abandoned-land-alerts.js does the I/O.
const { isTerminalStateType } = require('./linear-state-types.js');
const PREFIX = 'land:';
const HOUR = 3600 * 1000;
// A deleted ref only counts once the last failure is this old: a land run that
// is still finishing (and resolves on success itself) is left alone.
const GONE_MIN_AGE_H = 2;
// A ref whose card is finished: give a session a day to push a fix to the same
// ref (a later push re-fires and reopens the alert anyway).
const DONE_CARD_MIN_AGE_H = 24;

/** land/<ref> inside a land:<ref> key, or null. */
function refOfKey(key) {
  if (typeof key !== 'string' || !key.startsWith(PREFIX)) return null;
  const ref = key.slice(PREFIX.length);
  return /^land\/[A-Za-z0-9._/-]+$/.test(ref) && !ref.includes('..') ? ref : null;
}

/**
 * The Linear card a land ref is FOR, or null. Only a leading card id counts
 * (land/bro-9516-x, land/bro8932-x, land/job/linear-BRO-9490-y, land/codex-bro-8322,
 * land/worktree-bro-8949-x): a ref that merely mentions a card later in its name
 * (land/followup-to-bro-8000) is not that card's work.
 */
function cardOfRef(ref) {
  const m = /^land\/(?:job\/linear-|codex-|worktree-)?bro-?(\d{3,6})(?![0-9])/i.exec(String(ref || ''));
  return m ? `BRO-${m[1]}` : null;
}

/** Open land:<ref> conditions: [{ key, ref, card, lastSeen }]. */
function openLandAlerts(conditions) {
  const out = [];
  for (const [key, c] of Object.entries(conditions || {})) {
    if (!c || c.status !== 'open') continue;
    const ref = refOfKey(key);
    if (!ref) continue;
    out.push({ key, ref, card: cardOfRef(ref), lastSeen: c.lastSeen || c.firstSeen || null });
  }
  return out;
}

/**
 * Should this open land alert resolve?
 * ctx.remoteRefs: Set of land/* branch names on origin, or null when the list
 *   could not be read (then nothing resolves).
 * ctx.cardStateType: Linear state.type of the card the ref names, or null/undefined.
 * @returns {{resolve:boolean, reason:string}}
 */
function decideLandAlert(alert, { remoteRefs, cardStateType, now }) {
  if (!remoteRefs) return { resolve: false, reason: 'origin ref list unavailable' };
  const seen = Date.parse(alert.lastSeen || '');
  if (!Number.isFinite(seen)) return { resolve: false, reason: 'no last-seen time' };
  const ageH = (now - seen) / HOUR;
  if (!remoteRefs.has(alert.ref)) {
    return ageH >= GONE_MIN_AGE_H
      ? { resolve: true, reason: `branch ${alert.ref} no longer exists on origin` }
      : { resolve: false, reason: 'branch gone but last failure is too recent' };
  }
  if (isTerminalStateType(cardStateType)) {
    return ageH >= DONE_CARD_MIN_AGE_H
      ? { resolve: true, reason: `card ${cardOfRef(alert.ref)} is ${cardStateType}; the branch was left behind` }
      : { resolve: false, reason: 'card finished but last failure is too recent' };
  }
  return { resolve: false, reason: cardStateType ? `card still ${cardStateType}` : 'branch still live, no finished card' };
}

module.exports = { PREFIX, GONE_MIN_AGE_H, DONE_CARD_MIN_AGE_H, refOfKey, cardOfRef, openLandAlerts, decideLandAlert };
