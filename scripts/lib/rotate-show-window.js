/**
 * BRO-7381: start an unattended, --limit-capped run at a different offset each run, so shows that
 * keep failing (and never get a cast file) cannot hold the same slots forever.
 * `step` is a counter that moves once per run of THIS category (the workflow passes week / 3).
 */
function rotateShowWindow(shows, limit, step) {
  if (!Array.isArray(shows) || shows.length < 2 || !(limit > 0) || !Number.isFinite(step)) return shows;
  const off = (Math.floor(step) * limit) % shows.length;
  return shows.slice(off).concat(shows.slice(0, off));
}

const isOnStage = (s) => !!s && (s.status === 'open' || s.status === 'previews');

/**
 * BRO-7381 (Dec 2026): the 2026-12-07 weekly run spent 39 of its 40 slots on 2027 shows with no cast
 * announced while 18 running Off-Broadway shows never had a cast file. Shows on stage now go first,
 * capped at ON_STAGE_SHARE of the window so the rest of the queue still moves every run (shows on
 * stage that keep failing would otherwise hold every slot); both groups rotate within their slots.
 */
const ON_STAGE_SHARE = 0.75;
function prioritizeOnStage(shows, limit, step) {
  if (!Array.isArray(shows)) return shows;
  const pri = shows.filter(isOnStage);
  const rest = shows.filter((s) => !isOnStage(s));
  if (!(limit > 0)) return pri.concat(rest);
  const restSlots = rest.length ? Math.max(1, Math.min(rest.length, limit - Math.min(pri.length, Math.floor(limit * ON_STAGE_SHARE)))) : 0;
  const priSlots = Math.min(pri.length, limit - restSlots);
  const priRot = pri.length > priSlots ? rotateShowWindow(pri, priSlots, step) : pri;
  const restRot = rotateShowWindow(rest, restSlots || limit, step);
  return priRot.slice(0, priSlots).concat(restRot.slice(0, restSlots), priRot.slice(priSlots), restRot.slice(restSlots));
}

const EMPTY_CAST_RETRY_DAYS = 30;
// Fields a "nothing found" tombstone may carry. A file with anything else (replacements, billing,
// notes) holds data a retry would wipe, so it is never treated as a tombstone.
const TOMBSTONE_KEYS = new Set(['showId', 'source', 'sourceUrl', 'ibdbUrl', 'scrapedAt', 'lastAttemptAt', 'openingNightCast', 'currentCast']);

/** True for an empty, non-manual cast file whose only fields are tombstone fields. */
function isTombstoneShape(castFile) {
  if (!castFile || typeof castFile !== 'object' || Array.isArray(castFile)) return false;
  if (typeof castFile.source === 'string' && castFile.source.startsWith('manual')) return false;
  for (const [k, v] of Object.entries(castFile)) {
    if (TOMBSTONE_KEYS.has(k)) continue;
    if (v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) continue;
    return false;
  }
  const onc = castFile.openingNightCast;
  const cur = castFile.currentCast;
  return !((Array.isArray(onc) && onc.length) || (Array.isArray(cur) && cur.length));
}

/**
 * BRO-7381: an empty cast file (a "nothing found" tombstone) blocks a show forever on default runs.
 * For a show on stage now, a tombstone whose last attempt (scrapedAt, or lastAttemptAt written when a
 * retry failed transiently) is older than EMPTY_CAST_RETRY_DAYS is retried: casts are often announced
 * after the first search. So each show is retried at most once a month.
 */
function isStaleEmptyCastFile(castFile, show, now = Date.now()) {
  if (!isOnStage(show) || !isTombstoneShape(castFile)) return false;
  const times = [castFile.scrapedAt, castFile.lastAttemptAt].map((v) => Date.parse(v || '')).filter(Number.isFinite);
  if (!times.length) return true;
  return now - Math.max(...times) > EMPTY_CAST_RETRY_DAYS * 86400000;
}

module.exports = { rotateShowWindow, prioritizeOnStage, isStaleEmptyCastFile, isTombstoneShape, EMPTY_CAST_RETRY_DAYS, ON_STAGE_SHARE };
