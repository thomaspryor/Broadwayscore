'use strict';
// BRO-5405: seo-health.json went 6+ weeks stale (GSC 403 every Sunday) and the daily row only
// warned past 14 days. The weekly check should never be more than one missed run behind, so past
// 10 days the row is an ERROR (critical), not an advisory warn.
const STALE_ERROR_HOURS = 10 * 24;

/**
 * @param {{timestamp?: string, lastChecked?: string}|null} data parsed seo-health.json
 * @param {(iso: string) => number} hoursAgo
 * @param {(h: number) => string} formatAge
 * @returns {object|null} a health-check result when stale, else null
 */
function seoStalenessResult(data, hoursAgo, formatAge) {
  const stamp = data && (data.timestamp || data.lastChecked);
  const age = stamp ? hoursAgo(stamp) : Infinity;
  if (Number.isFinite(age) && age <= STALE_ERROR_HOURS) return null;
  return {
    name: 'SEO: health',
    status: 'error',
    message: Number.isFinite(age)
      ? `Last SEO check ${formatAge(age)} ago (>10d): the weekly check is failing or not running`
      : 'seo-health.json has no lastChecked timestamp',
    hint: 'gh run list --workflow check-seo-health.yml; a GSC 403 means the service account lost access to the Search Console property (re-add it under Settings > Users and permissions)',
  };
}
module.exports = { seoStalenessResult, STALE_ERROR_HOURS };
