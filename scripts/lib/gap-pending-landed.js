'use strict';
/**
 * gap-pending-landed.js: closes pending_push ledger rows whose text already
 * reached origin/main through another writer (2026-12-03).
 *
 * A pending_push row gets its 'recovered' row only from the in-process
 * onLanded callback of the script that accepted it. When the text lands by
 * another route (recover-wayback-reviews.js accepts, then a later collector
 * or CI checkpoint commits and pushes the file), nothing writes that row, so
 * the review stays "pending" forever and the nightly reports it as a stuck
 * upload: 9 of 9 stuck rows on 2026-12-03 were wayback-* accepts that were
 * already on origin/main (8 at the same path, 1 renamed when its critic was
 * identified).
 *
 * Rule: a pending row older than minAgeHours whose file is clean in the local
 * clone and whose origin/main copy holds at least the accepted text length is
 * closed as recovered. A file missing on origin whose show folder on origin
 * has a sibling with the same url closes as renamed (recovered on the
 * sibling). Anything else stays pending, so a real stuck upload still alerts.
 * Pure: all I/O is injected.
 */
const L = require('./gap-recovery-ledger');

const DEFAULT_MIN_AGE_HOURS = 6;
const LENGTH_SLACK = 0.9; // the checkpoint may normalise whitespace

function normUrl(u) {
  return String(u || '').trim().replace(/^https?:\/\/(www\.)?/i, '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
}

/** Latest live pending_push row per review key, with its timestamp. */
function latestPending(rows) {
  const info = L.pendingPushInfo(rows);
  const ts = new Map();
  for (const r of rows || []) if (info.has(r.reviewKey) && r.outcome === 'pending_push') ts.set(r.reviewKey, r.ts);
  return [...info.entries()].map(([key, i]) => ({ key, ts: ts.get(key) || null, info: i }));
}

function originHoldsText(rec, info) {
  if (!rec || typeof rec.fullText !== 'string' || !rec.fullText.length) return false;
  const want = Number(info.bytesAfter);
  return !Number.isFinite(want) || want <= 0 || rec.fullText.length >= Math.floor(want * LENGTH_SLACK);
}

/**
 * @param {object} a
 * @param {Array<{key,ts,info}>} a.pending   from latestPending(rows)
 * @param {(key:string)=>object|null} a.readOrigin  parsed origin/main copy or null
 * @param {(showDir:string)=>string[]|null} a.listOriginDir  review keys in that show folder on origin/main
 * @param {(key:string)=>boolean} a.isDirty  uncommitted change in the local clone
 * @returns {{rows:object[], closed:{key,how,to?}[], left:{key,why}[]}}
 */
function closeLandedPendings({ pending, readOrigin, listOriginDir, isDirty, nowMs = Date.now(), minAgeHours = DEFAULT_MIN_AGE_HOURS }) {
  const rows = []; const closed = []; const left = [];
  for (const { key, ts, info } of pending || []) {
    const t = Date.parse(ts || '');
    if (!Number.isFinite(t) || nowMs - t < minAgeHours * 3600e3) { left.push({ key, why: 'too_recent' }); continue; }
    if (isDirty(key)) { left.push({ key, why: 'uncommitted_locally' }); continue; }
    const rec = readOrigin(key);
    if (rec) {
      if (originHoldsText(rec, info)) { rows.push(...L.landingRows({ path: key }, info)); closed.push({ key, how: 'on_origin' }); }
      else left.push({ key, why: 'origin_copy_shorter' });
      continue;
    }
    const showDir = key.split('/')[0];
    const want = normUrl(info.url);
    const sib = want ? (listOriginDir(showDir) || []).filter((k) => k !== key).find((k) => {
      const s = readOrigin(k);
      return s && normUrl(s.url) === want && originHoldsText(s, info);
    }) : null;
    if (sib) { rows.push(...L.landingRows({ path: sib, renamedFrom: key }, info)); closed.push({ key, how: 'renamed', to: sib }); }
    else left.push({ key, why: 'not_on_origin' });
  }
  return { rows, closed, left };
}

module.exports = { closeLandedPendings, latestPending, DEFAULT_MIN_AGE_HOURS };
