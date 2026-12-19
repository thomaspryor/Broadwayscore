'use strict';
/**
 * Which shows should have their poster re-checked against the TodayTix API
 * (BRO-9339, from the Spring Awakening post-mortem in BRO-9320).
 *
 * Spring Awakening (Studio Seaview 2026) served a small August production's
 * art for four months. A scraped image was saved before TodayTix had art,
 * data/image-sources.json recorded nothing for it, and nothing ever looked
 * again once TodayTix posted the official poster. Only the --missing sweep
 * runs on a schedule, and it skips any row that already has a poster on disk.
 *
 * A row is a candidate while it is running or upcoming, has a TodayTix id, and
 * the source recorded for its thumbnail or poster is missing, a hand note, or
 * anything but a TodayTix catalogue asset. Once the fetch swaps in TodayTix art
 * the recorded source is a TodayTix asset and the row drops out by itself, so
 * no check-date state is kept. Pure: callers pass the data in.
 */
const { isTodayTixAsset } = require('./image-source-match');
const { isTourShow } = require('./tour-family');
const { hasActiveNoArtMarker } = require('./no-reliable-art');
const { todaytixApiArtEligible } = require('./image-fetch-selection');
const { posterHasDrifted } = require('./poster-drift');
const { isRejectedTodayTixId } = require('./todaytix-rejected-filter');

const DAY = 86400000;
const DEFAULT_LIMIT = 8;
const FORMATS = ['poster']; // thumbnail often stays old after an upgrade (crop rule), so it must not keep a row selected forever
// Markets where TodayTix key art is the reference. A regional or fringe row's own venue art is often the
// right one, and its TodayTix listing (when it has one) is frequently another run of the title.
const UPGRADE_CATEGORIES = new Set(['broadway', 'off-broadway', 'west-end']);

/** 'todaytix' | 'manual' | 'none' | 'other' for one recorded source value. */
function posterSourceKind(value) {
  if (!value || typeof value !== 'string') return 'none';
  if (/^manual:/i.test(value)) return 'manual';
  return isTodayTixAsset(value) ? 'todaytix' : 'other';
}

/** Why this row's art should be re-checked against TodayTix, or null when it should not. */
function posterUpgradeReason(show, sources, { todaytixIds = {}, now = Date.now(), livePosters = {} } = {}) {
  if (!show || show.status === 'closed' || isTourShow(show) || !UPGRADE_CATEGORIES.has(show.category)) return null;
  if (!todaytixApiArtEligible(show, now)) return null;
  if (!(show.todaytixId || (todaytixIds[show.id] && todaytixIds[show.id].id))) return null;
  if (hasActiveNoArtMarker(show, now)) return null;
  const entry = (sources && sources[show.id]) || {};
  const kinds = FORMATS.map((f) => posterSourceKind(entry[f]));
  // Hand-set art is deliberate: a person chose it, so never overwrite it.
  if (kinds.includes('manual')) return null;
  if (kinds.every((k) => k === 'todaytix')) {
    // BRO-9583: TodayTix art recorded, but the producers may have replaced it since.
    const tid = show.todaytixId || (todaytixIds[show.id] && todaytixIds[show.id].id);
    // A rejected listing id is never used by the fetcher, so its art could never match: skip it or it holds a daily slot forever.
    if (isRejectedTodayTixId(show, tid)) return null;
    return posterHasDrifted(entry.poster, livePosters[String(tid)]) ? 'TodayTix key art changed' : null;
  }
  return kinds.every((k) => k === 'none') ? 'no recorded source' : `source is not TodayTix (${kinds.join('/')})`;
}

// A show this close to its opening is looked at every run: it is the one a reader is about to open.
const PRIORITY_AHEAD_DAYS = 21;
const PRIORITY_BEHIND_DAYS = 14;

/**
 * At most `limit` candidates for this run. Shows opening within PRIORITY_AHEAD_DAYS (or opened in the last
 * PRIORITY_BEHIND_DAYS) always come first. The rest take a rotating window over the sorted list, advanced one
 * window per UTC day, so every candidate is re-checked within ceil(n / limit) days. There is no check-date state:
 * a row with correct non-TodayTix art costs one single-show fetch per cycle, and a row that gets TodayTix art
 * drops out of the list by itself.
 */
function selectPosterUpgrades(shows, sources, { todaytixIds = {}, now = Date.now(), limit = DEFAULT_LIMIT, livePosters = {} } = {}) {
  const priority = [];
  const rest = [];
  for (const show of shows || []) {
    const reason = posterUpgradeReason(show, sources, { todaytixIds, now, livePosters });
    if (!reason) continue;
    const opens = Date.parse(show.openingDate || '');
    const days = Number.isFinite(opens) ? (opens - now) / DAY : Infinity;
    const hot = days <= PRIORITY_AHEAD_DAYS && days >= -PRIORITY_BEHIND_DAYS;
    (hot ? priority : rest).push({ id: show.id, reason, gap: Number.isFinite(days) ? Math.abs(days) : Infinity });
  }
  priority.sort((a, b) => a.gap - b.gap || a.id.localeCompare(b.id));
  rest.sort((a, b) => a.id.localeCompare(b.id));
  const picked = priority.slice(0, Math.max(1, Math.ceil(limit / 2))); // cap so stuck hot rows cannot starve the rotation
  const room = limit - picked.length;
  if (room > 0 && rest.length) {
    const day = Math.floor(now / DAY);
    const start = (day * room) % rest.length;
    for (let i = 0; i < Math.min(room, rest.length); i++) picked.push(rest[(start + i) % rest.length]);
  }
  return picked.map(({ id, reason }) => ({ id, reason }));
}

module.exports = { PRIORITY_AHEAD_DAYS, PRIORITY_BEHIND_DAYS, UPGRADE_CATEGORIES, posterSourceKind, posterUpgradeReason, selectPosterUpgrades, DEFAULT_LIMIT };
