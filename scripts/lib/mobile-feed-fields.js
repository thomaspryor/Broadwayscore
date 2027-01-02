/**
 * Small app-feed field builders (BRO-9111), shared by
 * scripts/generate-mobile-show-details.js (per-show `sh`, `lr`, `aw.oth`) and
 * scripts/generate-mobile-data.js (`tl`, `closingExtensionCount`).
 * Pure: tests/unit/mobile-feed-fields.test.mjs.
 */

const { tidyRush, programLabel } = require('./special-lottery');
const { getClosingExtensionCount } = require('../../src/lib/closing-extensions');

/**
 * Optional app index field (BRO-10460). Consumers should default an absent
 * count to zero. Send the website's effective count so final/cut-short extensions
 * still read "Closes"; raw history length would mislabel those runs.
 */
function mobileClosingFields(show) {
  const count = getClosingExtensionCount(show);
  return count > 0 ? { closingExtensionCount: count } : {};
}

/** Weeks sent in `sh.ws`: the current week plus up to three ahead. */
const SHOWTIMES_MAX_WEEKS = 4;

/**
 * Per-show `sh`. `wk`/`days` is the week the app opens on (the scrape's
 * current Monday when stored, else the first week not yet over, else the
 * latest); `ws` holds that week and up to three later ones, keyed by Monday,
 * so the app can page forward. Older apps read only `wk`/`days`.
 *
 * @param {{ weeks?: Record<string, Array<{m: string|null, e: string|null}>> } | undefined} schedule
 * @param {string | null | undefined} currentMonday "YYYYMMDD" from show-schedules.json
 * @param {boolean} [fromSeller] the times came from a ticket seller: sends `sl`, so the app gives
 *   the Broadway schedule source no credit line (BRO-10206)
 */
function mobileShowtimes(schedule, currentMonday, fromSeller = false) {
  const weeks = schedule && schedule.weeks;
  if (!weeks) return null;
  const keys = Object.keys(weeks).filter(k => /^\d{8}$/.test(k) && Array.isArray(weeks[k])).sort();
  if (keys.length === 0) return null;
  let start = keys.length - 1;
  if (currentMonday && /^\d{8}$/.test(currentMonday)) {
    const i = keys.findIndex(k => k >= currentMonday);
    if (i >= 0) start = i;
  }
  const sent = keys.slice(start, start + SHOWTIMES_MAX_WEEKS);
  const wk = sent[0];
  const out = { wk, days: weeks[wk] };
  if (sent.length > 1) {
    out.ws = {};
    for (const k of sent) out.ws[k] = weeks[k];
  }
  if (fromSeller) out.sl = 1;
  return out;
}

/** One lottery/rush option in short keys; `ty` (general | digital | student) only when the source has it. */
function mobileDiscountOption(x) {
  if (!x) return undefined;
  const o = {
    p: x.price ?? null, t: x.time ?? null, loc: x.location ?? null,
    inst: x.instructions ?? null, url: x.url ?? null, pl: x.platform ?? null,
  };
  if (typeof x.type === 'string' && x.type) o.ty = x.type;
  return o;
}

/** Per-show `lr`, or null when the show has no option. */
function mobileLotteryRush(row) {
  if (!row) return null;
  const lr = tidyRush(row);
  const obj = {};
  if (lr.lottery) obj.lo = mobileDiscountOption(lr.lottery);
  if (lr.rush) obj.ru = mobileDiscountOption(lr.rush);
  if (lr.digitalRush) obj.dr = mobileDiscountOption(lr.digitalRush);
  if (lr.studentRush) obj.sr = mobileDiscountOption(lr.studentRush);
  if (lr.standingRoom) obj.so = mobileDiscountOption(lr.standingRoom);
  // Special lottery: its own program name ("HipTix", "LincTix").
  if (lr.specialLottery) obj.sl = { ...mobileDiscountOption(lr.specialLottery), nm: programLabel(lr.specialLottery.name) ?? null };
  return Object.keys(obj).length > 0 ? obj : null;
}

/**
 * Non-Tony ceremonies for `aw.oth`: [awards.json key, chip label]. Labels are
 * the `short` names in src/config/ceremonies.ts (Olivier is the West End's
 * main award, shown in the same row).
 */
const OTHER_CEREMONY_LABELS = [
  ['lortel', 'Lortel Award'],
  ['dramadesk', 'Drama Desk'],
  ['outerCriticsCircle', 'Outer Critics'],
  ['dramaLeague', 'Drama League'],
  ['nyDramaCritics', 'NY Drama Critics'],
  ['obie', 'Obie Award'],
  ['oba', 'OBA Award'],
  ['olivier', 'Olivier'],
  ['criticsCircle', 'Critics Circle'],
  ['eveningStandard', 'Evening Standard'],
  ['whatsOnStage', 'WhatsOnStage'],
  // Display-only, merged in by scripts/lib/grammy-awards.js (BRO-9260).
  ['grammy', 'Grammy'],
];

/** `aw.oth` rows ({n, w, nm}), most wins first, or [] when none. */
function mobileOtherAwards(awardsEntry) {
  const oth = [];
  if (!awardsEntry) return oth;
  for (const [key, label] of OTHER_CEREMONY_LABELS) {
    const c = awardsEntry[key];
    if (!c) continue;
    const w = (c.wins || []).length;
    const nm = c.nominationCount ?? c.nominations ?? (c.nominatedFor || []).length;
    if (w === 0 && nm === 0) continue;
    oth.push({ n: label, w, nm });
  }
  return oth.sort((a, b) => b.w - a.w);
}

/** mobile-shows.json `tl`: platform, url, and `pf` (lowest price) when known. */
function mobileTicketLinks(links) {
  return (links || []).map(l => {
    const o = { p: l.platform, u: l.url };
    if (typeof l.priceFrom === 'number' && Number.isFinite(l.priceFrom) && l.priceFrom > 0) o.pf = l.priceFrom;
    return o;
  });
}

module.exports = {
  SHOWTIMES_MAX_WEEKS,
  OTHER_CEREMONY_LABELS,
  mobileClosingFields,
  mobileShowtimes,
  mobileDiscountOption,
  mobileLotteryRush,
  mobileOtherAwards,
  mobileTicketLinks,
};
