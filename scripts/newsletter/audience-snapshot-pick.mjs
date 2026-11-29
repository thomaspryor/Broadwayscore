// Picks the audience-grade snapshot the newsletter's "Biggest Mover" audience
// rows compare against. Two sources share one shape (shows[id].combinedScore,
// designation, sources.*.reviewCount):
//   - the PRIVATE full-corpus weekly history (core-data repo,
//     audience-history/YYYY-MM-DD.json, snapshot-audience-history.yml, every
//     Monday, all shows, freshness-guarded), preferred;
//   - the public Tony-season files (data/audience-snapshots/<season>-YYYY-MM-DD.json,
//     April to June only), fallback.
//
// The baseline must be close to the issue week. The 2026-11-23 draft compared
// against the June 30 Tony file and printed Heated Rivalry "+1364 audience
// reviews, A- to A+" as this week's move when it was five months of drift. A
// baseline older than maxAgeDays before weekStart returns null and the
// audience rows are left out.
export const AUDIENCE_BASELINE_MAX_AGE_DAYS = 10;

export function pickAudienceSnapshot(files, weekStartStr, maxAgeDays = AUDIENCE_BASELINE_MAX_AGE_DAYS) {
  const dated = (files || [])
    .filter(f => /^(\d{4}-\d{2}-)?\d{4}-\d{2}-\d{2}\.json$/.test(f) && !f.includes('baseline'))
    .map(f => ({ f, date: (f.match(/(\d{4}-\d{2}-\d{2})\.json$/) || [])[1] }))
    .filter(x => x.date && x.date <= weekStartStr)
    .sort((a, b) => a.date.localeCompare(b.date));
  const latest = dated[dated.length - 1];
  if (!latest) return null;
  const ageDays = (Date.parse(weekStartStr + 'T00:00:00Z') - Date.parse(latest.date + 'T00:00:00Z')) / 86400000;
  if (!(ageDays <= maxAgeDays)) return null;
  return latest.f;
}
