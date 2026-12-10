'use strict';
/**
 * mobile-critic-links.js — BRO-9116 correctness check: every critic (`cs`)
 * and outlet (`oi`) link on an app show-detail review row must resolve to a
 * generated critic entry (public/data/critics/c-<hhh>.json) or outlet file
 * (public/data/outlets/<oi>.json), else the app's link opens an error screen.
 * Pure; scripts/check-mobile-critic-links.js reads the files.
 */

/**
 * @param {Array<{ id: string, detail: { rv?: Array<{ cs?: string, oi?: string }> } }>} details
 * @param {(slug: string) => boolean} hasCritic
 * @param {(id: string) => boolean} hasOutlet
 * @returns {{ rows: number, cs: number, oi: number, dangling: Array<{ show: string, kind: 'cs'|'oi', value: string }> }}
 */
function findDanglingLinks(details, hasCritic, hasOutlet) {
  const res = { rows: 0, cs: 0, oi: 0, dangling: [] };
  for (const { id, detail } of details) {
    for (const r of (detail && detail.rv) || []) {
      res.rows++;
      if (r.cs !== undefined) {
        res.cs++;
        if (typeof r.cs !== 'string' || !hasCritic(r.cs)) res.dangling.push({ show: id, kind: 'cs', value: String(r.cs) });
      }
      if (r.oi !== undefined) {
        res.oi++;
        if (typeof r.oi !== 'string' || !/^[a-z0-9-]+$/.test(r.oi) || !hasOutlet(r.oi)) res.dangling.push({ show: id, kind: 'oi', value: String(r.oi) });
      }
    }
  }
  return res;
}

module.exports = { findDanglingLinks };
