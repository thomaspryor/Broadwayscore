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
const WORK_ON_MAIN_MIN_AGE_H = 24;

// BRO-9774: expensive Git evidence is only useful for an old, still-live ref.
function workOnMainEligible(alert, { remoteRefs, now }) {
  const seen = Date.parse(alert.lastSeen || '');
  return Boolean(remoteRefs && remoteRefs.has(alert.ref)
    && refOfKey(`${PREFIX}${alert.ref}`) && Number.isFinite(seen)
    && Number.isFinite(now) && now - seen >= WORK_ON_MAIN_MIN_AGE_H * HOUR);
}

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

/**
 * The base name a land ref's -vN retries share: land/codex-bro-7560-v2 and
 * land/codex-bro-7560 both give land/codex-bro-7560. Returns { base, n } with
 * n = 1 for the unsuffixed ref.
 * BRO-9201: sessions also name the retry with a bare -N (land/bro-9578-app-promo
 * landed as land/bro-9578-app-promo-3), so -N counts too, but only when the base
 * left over still names a card (land/bro-134 is card BRO-134, not "land/bro" v134).
 */
function refVersion(ref) {
  const s = String(ref || '');
  const v = /^(.*)-v(\d{1,3})$/.exec(s);
  if (v) return { base: v[1], n: Number(v[2]) };
  const bare = /^(.*)-(\d{1,2})$/.exec(s);
  if (bare && cardOfRef(bare[1])) return { base: bare[1], n: Number(bare[2]) };
  return { base: s, n: 1 };
}

/**
 * BRO-9555: a later -vN retry of this ref (the "squash onto fresh main and push
 * a NEW -v2 ref" recovery) that landed after the alert's last failure. Then the
 * ref's work is on main and the ref itself never lands, even while its card
 * stays open for other work. Matching is by name and time only: the -vN
 * convention is the squash-retry of the same work (CLOUD.md Landing), and a
 * new push to the old ref re-fires and reopens the alert, so a wrong resolve
 * corrects itself (a red run opens a new incident with a newer lastSeen, which
 * no earlier landing can supersede; a green run deletes the ref). Accepted
 * risk: a retry that carried only part of the ref's work also resolves it.
 * landedBranches: Map(branch -> landed ISO time)
 * from data/audit/landings.jsonl. Returns the superseding branch or null.
 */
function supersedingLanding(ref, lastSeen, landedBranches) {
  if (!landedBranches || typeof landedBranches.get !== 'function') return null;
  const seen = Date.parse(lastSeen || '');
  if (!Number.isFinite(seen)) return null;
  const { base, n } = refVersion(ref);
  for (const [branch, ts] of landedBranches) {
    const v = refVersion(branch);
    if (v.base !== base || v.n <= n) continue;
    const t = Date.parse(ts || '');
    if (Number.isFinite(t) && t >= seen) return branch;
  }
  return null;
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
 * ctx.landedBranches: optional Map(branch -> landed ISO time) from landings.jsonl.
 * ctx.workOnMain: optional Git evidence for this ref from checkLandAlertWorkOnMain.
 * @returns {{resolve:boolean, reason:string}}
 */
function decideLandAlert(alert, { remoteRefs, cardStateType, now, landedBranches, workOnMain }) {
  if (!remoteRefs) return { resolve: false, reason: 'origin ref list unavailable' };
  const seen = Date.parse(alert.lastSeen || '');
  if (!Number.isFinite(seen)) return { resolve: false, reason: 'no last-seen time' };
  const ageH = (now - seen) / HOUR;
  if (!remoteRefs.has(alert.ref)) {
    return ageH >= GONE_MIN_AGE_H
      ? { resolve: true, reason: `branch ${alert.ref} no longer exists on origin` }
      : { resolve: false, reason: 'branch gone but last failure is too recent' };
  }
  const sup = supersedingLanding(alert.ref, alert.lastSeen, landedBranches);
  if (sup && ageH >= GONE_MIN_AGE_H) {
    return { resolve: true, reason: `superseded: ${sup} landed after this ref's last failure` };
  }
  if (workOnMainEligible(alert, { remoteRefs, now }) && workOnMain?.onMain === true && workOnMain.ref === alert.ref) {
    return { resolve: true, reason: `work already on main: ${workOnMain.reason}` };
  }
  if (isTerminalStateType(cardStateType)) {
    return ageH >= DONE_CARD_MIN_AGE_H
      ? { resolve: true, reason: `card ${cardOfRef(alert.ref)} is ${cardStateType}; the branch was left behind` }
      : { resolve: false, reason: 'card finished but last failure is too recent' };
  }
  return { resolve: false, reason: cardStateType ? `card still ${cardStateType}` : 'branch still live, no finished card' };
}

module.exports = { PREFIX, GONE_MIN_AGE_H, DONE_CARD_MIN_AGE_H, WORK_ON_MAIN_MIN_AGE_H, workOnMainEligible, refOfKey, cardOfRef, refVersion, supersedingLanding, openLandAlerts, decideLandAlert };
