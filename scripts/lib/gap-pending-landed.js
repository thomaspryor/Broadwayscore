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
 * clone closes as recovered only when origin/main provably holds the ACCEPTED
 * text, not merely a long enough one:
 *   - the row has detail.acceptedHash: origin's fullText hash must equal it;
 *   - legacy rows without one (wayback accepts before 2026-12-03): origin's
 *     text must differ from origin's text as it stood when the row was written
 *     (so the commit happened after the accept) AND be >= 90% of bytesAfter.
 * A file missing on origin closes as renamed only when exactly one sibling in
 * the show folder on origin has the same url and passes the same proof.
 * When the local copy equals origin's yet origin does NOT hold the accepted
 * text, the accepted write was undone (8 of 9 on 2026-12-03: an archive copy
 * 18-24 chars shorter than the stored text, later put back); it can never
 * upload, so it closes as non_evidence 'accepted_write_undone' (not recovered).
 * A local copy that differs from origin (uncommitted OR committed but not
 * pushed) always stays pending, so a real stuck upload still alerts.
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

/**
 * Does origin's copy provably hold the accepted text?
 * @param {object|null} rec       origin/main copy now
 * @param {object|null} before    origin/main copy as of the pending row's ts (null: file absent then)
 */
function originHoldsAccepted(rec, before, info, hashText) {
  if (!rec || typeof rec.fullText !== 'string' || !rec.fullText.length) return 'origin_empty';
  if (info.acceptedHash) return hashText(rec.fullText) === info.acceptedHash ? null : 'origin_hash_differs';
  const want = Number(info.bytesAfter);
  if (!Number.isFinite(want) || want <= 0) return 'no_accepted_length';
  if (rec.fullText.length < Math.floor(want * LENGTH_SLACK)) return 'origin_copy_shorter';
  if (before === undefined) return 'origin_history_unreadable';
  if (before && before.fullText === rec.fullText) return 'origin_unchanged_since_accept';
  return null;
}

/**
 * @param {object} a
 * @param {Array<{key,ts,info}>} a.pending   from latestPending(rows)
 * @param {(key:string)=>object|null} a.readOrigin  parsed origin/main copy or null
 * @param {(showDir:string)=>string[]|null} a.listOriginDir  review keys in that show folder on origin/main
 * @param {(key:string, ts:string)=>object|null|undefined} a.readOriginBefore  origin/main copy as of ts (null: absent, undefined: history unreadable -> stays pending)
 * @param {(key:string)=>boolean} a.localDiffers  local working copy differs from origin/main's (uncommitted or unpushed)
 * @param {(text:string)=>string} a.hashText  sha256 hex, the driver's acceptedHash recipe
 * @returns {{rows:object[], closed:{key,how,to?}[], left:{key,why}[]}}
 */
function closeLandedPendings({ pending, readOrigin, readOriginBefore, listOriginDir, localDiffers, hashText, nowMs = Date.now(), minAgeHours = DEFAULT_MIN_AGE_HOURS }) {
  const rows = []; const closed = []; const left = [];
  for (const { key, ts, info } of pending || []) {
    const t = Date.parse(ts || '');
    if (!Number.isFinite(t) || nowMs - t < minAgeHours * 3600e3) { left.push({ key, why: 'too_recent' }); continue; }
    if (localDiffers(key)) { left.push({ key, why: 'local_differs_from_origin' }); continue; }
    const rec = readOrigin(key);
    if (rec) {
      const why = originHoldsAccepted(rec, readOriginBefore(key, ts), info, hashText);
      if (!why) { rows.push(...L.landingRows({ path: key }, info)); closed.push({ key, how: 'on_origin' }); }
      else if (why === 'origin_history_unreadable') left.push({ key, why });
      else { rows.push(undoneRow(key, info, why, rec)); closed.push({ key, how: 'undone', why }); }
      continue;
    }
    const showDir = key.split('/')[0];
    const want = normUrl(info.url);
    const sibs = want ? (listOriginDir(showDir) || []).filter((k) => k !== key).filter((k) => {
      const s = readOrigin(k);
      return s && normUrl(s.url) === want;
    }) : [];
    if (sibs.length !== 1) { left.push({ key, why: sibs.length ? 'ambiguous_rename' : 'not_on_origin' }); continue; }
    const sib = sibs[0];
    const why = localDiffers(sib) ? 'sibling_local_differs' : originHoldsAccepted(readOrigin(sib), readOriginBefore(sib, ts), info, hashText);
    if (!why) { rows.push(...L.landingRows({ path: sib, renamedFrom: key }, info)); closed.push({ key, how: 'renamed', to: sib }); }
    else left.push({ key, why: `rename_${why}` });
  }
  return { rows, closed, left };
}

/** The accepted text is gone from both the clone and origin: it can never upload. */
function undoneRow(key, info, why, rec) {
  return L.makeRow({ ts: new Date(Date.now() + 1).toISOString(), reviewKey: key, gapClass: info.gapClass, strategy: info.strategy, outcome: 'non_evidence', reason: 'accepted_write_undone', url: info.url, runId: info.runId, bytesBefore: info.bytesBefore, bytesAfter: info.bytesAfter, detail: { why, originLen: rec && typeof rec.fullText === 'string' ? rec.fullText.length : null } });
}

function sha256Text(text) { return require('crypto').createHash('sha256').update(String(text || '')).digest('hex'); }

module.exports = { closeLandedPendings, latestPending, sha256Text, DEFAULT_MIN_AGE_HOURS };
