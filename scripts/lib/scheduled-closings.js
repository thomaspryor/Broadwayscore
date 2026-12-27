'use strict';
/**
 * BRO-6837: how many shows that were open when the validation baseline was
 * written have since closed on their own scheduled closingDate. health-check's
 * "Sync: baseline drift" subtracts these from the open-show drop, so a weekend
 * of planned closings is not reported to the owner as lost data.
 *
 * Only shows listed in baseline.openShowIds count (written by validate-data.js),
 * so a show that closed before the baseline, or one that disappeared from
 * shows.json, is never excused. A baseline without openShowIds (written before
 * this change) excuses nothing. Pure.
 *
 * @param {Array<{id?:string, status?:string, closingDate?:string}>} shows
 * @param {{openShowIds?:string[]}|null|undefined} baseline
 * @param {Date} [now]
 * @returns {number}
 */
function countScheduledClosingsSince(shows, baseline, now = new Date()) {
  if (!Array.isArray(shows) || !baseline || !Array.isArray(baseline.openShowIds)) return 0;
  const wasOpen = new Set(baseline.openShowIds);
  const today = now.toISOString().slice(0, 10);
  let n = 0;
  for (const s of shows) {
    if (!s || !wasOpen.has(s.id) || s.status !== 'closed') continue;
    const d = typeof s.closingDate === 'string' ? s.closingDate.slice(0, 10) : '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d <= today) n++;
  }
  return n;
}

/**
 * BRO-9607: how many shows were deliberately retired (scripts/lib/retired-show-ids.js
 * writes {id, retiredAt} to data/retired-show-ids.json) after the validation
 * baseline was written and are absent from shows.json now. health-check's
 * "Sync: baseline drift" subtracts these from the total-show drop, so an
 * approved duplicate removal (evita-2027 on 2026-12-18) is not reported as
 * lost data until the next baseline refresh.
 *
 * Only entries with a parseable retiredAt strictly after baseline.updatedAt
 * count, so a show that vanished without a retirement record is never
 * excused, and a baseline without updatedAt excuses nothing. The baseline
 * stores no full id list, so a show both added and retired between two
 * baselines is also counted (rare; it can mask one loss until the next
 * refresh). opts.onlyIds restricts the count to those ids (health-check
 * passes baseline.openShowIds to excuse the open-show drop exactly). Pure.
 *
 * @param {Array<{id?:string}>} shows
 * @param {Array<{id?:string, retiredAt?:string}>} retired
 * @param {{updatedAt?:string}|null|undefined} baseline
 * @param {{onlyIds?:string[]}} [opts]
 * @returns {number}
 */
function countRetiredSince(shows, retired, baseline, opts = {}) {
  if (!Array.isArray(shows) || !Array.isArray(retired) || !baseline) return 0;
  const since = Date.parse(baseline.updatedAt);
  if (!Number.isFinite(since)) return 0;
  const present = new Set(shows.map(s => s && s.id).filter(Boolean));
  const only = Array.isArray(opts.onlyIds) ? new Set(opts.onlyIds) : null;
  const seen = new Set();
  for (const r of retired) {
    if (!r || typeof r.id !== 'string' || present.has(r.id) || seen.has(r.id)) continue;
    if (only && !only.has(r.id)) continue;
    const at = Date.parse(r.retiredAt);
    if (Number.isFinite(at) && at > since) seen.add(r.id);
  }
  return seen.size;
}

module.exports = { countScheduledClosingsSince, countRetiredSince };
