'use strict';
// BRO-9052: "is this staged production already a show?" Keyed on title + the venue name before its first comma (a one-word
// house like "inkBoat, Oakland, CA" must match "inkBoat"), and only the same run when the openings are within 150 days
// (a remount a year later is a new production).
function buildHaveProd(shows, hubSlug, norm) {
  const venueKey = (v) => norm(String(v || '').split(',')[0]).split(' ').slice(0, 2).join(' ');
  const map = new Map();
  for (const s of shows) {
    if (!(s.localOnly || s.city === hubSlug)) continue;
    const k = `${norm(s.title)}|${venueKey(s.venue)}`;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(s.openingDate || null);
  }
  return (p) => (map.get(`${norm(p.title)}|${venueKey(p.theatre)}`) || []).some((d) => !d || !p.start || Math.abs(Date.parse(d) - Date.parse(p.start)) < 150 * 86400000);
}
module.exports = { buildHaveProd };
