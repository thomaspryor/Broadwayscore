'use strict';
/**
 * mobile-critic-links.js — BRO-9116 correctness check: every critic (`cs`)
 * and outlet (`oi`) link on an app show-detail review row must resolve to a
 * generated critic entry (public/data/critics/c-<hhh>.json) or outlet file
 * (public/data/outlets/<oi>.json), else the app's link opens an error screen.
 *
 * It must also never pass vacuously: detail files from before schema v7 carry
 * no links at all, so "0 dangling links" over them proves nothing. The check
 * fails when there are no detail files, when any is older than v7 or
 * unreadable, when review rows exist but not one carries a cs or oi link, or
 * when a generated outlet or critic file is not valid JSON.
 *
 * Pure; scripts/check-mobile-critic-links.js reads the files.
 */

const DETAIL_MIN_VERSION = 7;
const OUTLET_ID_RE = /^[a-z0-9-]+$/;
// public/data/shows/<id>.json; sidecars such as <id>.social.json are not detail files.
const DETAIL_FILE_RE = /^[^.]+\.json$/;

/** Whether a public/data/shows file name is a show-detail file (not a sidecar). */
function isDetailFileName(name) {
  return DETAIL_FILE_RE.test(name);
}

/**
 * { cs, oi } for one reviews.json row, given the link lookups the detail
 * generator loads (scripts/generate-mobile-show-details.js): each null when
 * the web or the app has no page. `oi` only for an outlet slug the critics
 * generator writes a file for (lib.isAppOutletId, src/lib/mobile-critics.ts).
 * @param {{ getCriticSlugByName: (n: string) => string|null, getOutletSlugById: (id: string) => string|null, isAppOutletId: (s: unknown) => boolean } | null} lib
 * @param {{ criticName?: string|null, outletId?: string|null }} r
 */
function criticLinksWith(lib, r) {
  if (!lib) return { cs: null, oi: null };
  const oi = r.outletId ? lib.getOutletSlugById(r.outletId) : null;
  return {
    cs: r.criticName ? lib.getCriticSlugByName(r.criticName) : null,
    oi: oi && lib.isAppOutletId(oi) ? oi : null,
  };
}

/**
 * @param {Array<{ id: string, detail: { _v?: number, rv?: Array<{ cs?: string, oi?: string }> } }>} details every parsed detail file
 * @param {(slug: string) => boolean} hasCritic
 * @param {(id: string) => boolean} hasOutlet
 * @param {{ unreadable?: string[], badFiles?: string[], minVersion?: number }} [opts]
 *   unreadable: detail files that would not parse; badFiles: critic/outlet files that would not parse
 * @returns {{ ok: boolean, files: number, rows: number, cs: number, oi: number,
 *   dangling: Array<{ show: string, kind: 'cs'|'oi', value: string }>, failures: string[] }}
 */
function findDanglingLinks(details, hasCritic, hasOutlet, opts = {}) {
  const { unreadable = [], badFiles = [], minVersion = DETAIL_MIN_VERSION } = opts;
  const res = { ok: false, files: details.length, rows: 0, cs: 0, oi: 0, dangling: [], failures: [] };
  const stale = [];
  for (const { id, detail } of details) {
    const v = detail && detail._v;
    if (typeof v !== 'number' || v < minVersion) stale.push(`${id} (_v ${v === undefined ? 'missing' : v})`);
    for (const r of (detail && Array.isArray(detail.rv) ? detail.rv : [])) {
      res.rows++;
      if (r.cs !== undefined) {
        res.cs++;
        if (typeof r.cs !== 'string' || !hasCritic(r.cs)) res.dangling.push({ show: id, kind: 'cs', value: String(r.cs) });
      }
      if (r.oi !== undefined) {
        res.oi++;
        if (typeof r.oi !== 'string' || !OUTLET_ID_RE.test(r.oi) || !hasOutlet(r.oi)) res.dangling.push({ show: id, kind: 'oi', value: String(r.oi) });
      }
    }
  }
  const eg = list => list.slice(0, 5).join(', ') + (list.length > 5 ? ', ...' : '');
  if (stale.length) res.failures.push(`${stale.length} detail files are older than schema v${minVersion} (no cs/oi links; regenerate with scripts/generate-mobile-show-details.js): ${eg(stale)}`);
  if (unreadable.length) res.failures.push(`${unreadable.length} detail files are not valid JSON: ${eg(unreadable)}`);
  if (badFiles.length) res.failures.push(`${badFiles.length} critic/outlet files are not valid JSON: ${eg(badFiles)}`);
  if (!details.length && !unreadable.length) res.failures.push('no detail files to check');
  if (res.rows > 0 && res.cs === 0 && res.oi === 0) res.failures.push(`${res.rows} review rows but not one cs or oi link (did the critic-link library fail to load?)`);
  res.ok = res.dangling.length === 0 && res.failures.length === 0;
  return res;
}

module.exports = { DETAIL_MIN_VERSION, isDetailFileName, criticLinksWith, findDanglingLinks };
