// Maps the bwayrush scraper's top-level `special` ({name, price}) onto the
// `specialLottery` field that ShowLotteryRush / LotteryRushCard actually read
// (BRO-6862). The program name (MTC $35, HipTix, LincTix) stays in `name`
// because those programs are age-restricted.
'use strict';

/** Mutates and returns the row. An existing specialLottery always wins. */
function mapSpecialToSpecialLottery(row) {
  if (!row || typeof row !== 'object' || !row.special) return row;
  const s = row.special;
  if (!row.specialLottery && s && s.name && typeof s.price === 'number') {
    row.specialLottery = {
      name: s.name,
      platform: s.platform || '',
      url: s.url || '',
      price: s.price,
      instructions: s.instructions || '',
    };
  }
  delete row.special;
  return row;
}

// Named access programs (age/eligibility-restricted, sold by the theatre).
// They are NOT a lottery: the "promote lone specialLottery -> lottery" and
// "dedupe lottery vs specialLottery" cleanups must leave them alone, or the
// next scrape turns "MTC $35" back into an unnamed $35 lottery (BRO-6878 review).
const ACCESS_PROGRAM_NAMES = new Set(['MTC $35', 'HipTix', 'LincTix', 'Ponyboy Seat']);
function isAccessProgram(sl) {
  return !!(sl && typeof sl.name === 'string' && ACCESS_PROGRAM_NAMES.has(sl.name));
}

/** The program name as printed beside its price: "MTC $35" next to a "$35" chip
 *  read "$35 MTC $35" (BRO-10235). The stored name keeps its price, because
 *  ACCESS_PROGRAM_NAMES matches on it. */
function programLabel(name) {
  if (typeof name !== 'string') return name;
  const bare = name.replace(/\s*[$£]\d+(?:\.\d+)?\s*/g, ' ').replace(/\banniv\./i, 'Anniversary').trim();
  return bare || name;
}

/** Puts each rush under the kind it is, once, for every page and feed (BRO-10235).
 *  - An app-only rush stored as the general one (Harry Potter, The Fantasticks)
 *    showed the box office badge and a map pin beside "TodayTix": it is a digital rush.
 *  - A rush sold at the window that also carries its online twin's link sent
 *    "Box Office Rush" to TodayTix (& Juliet, Now You See Me Live): the digital
 *    rush beside it keeps the link. */
function tidyRush(row) {
  const { rush, digitalRush } = row || {};
  if (!rush || !rush.platform) return row;
  const hasWindow = !!String(rush.location || '').trim();
  if (!digitalRush && !hasWindow && rush.type === 'digital') return { ...row, rush: null, digitalRush: rush };
  if (!digitalRush || !hasWindow || rush.platform !== digitalRush.platform) return row;
  return { ...row, rush: { ...rush, platform: '', url: '' } };
}

/** The one rush a page, chip or email has room for: the cheaper of the general
 *  and the app rush. 18 shows had only the app one, and every reader that asked
 *  for `rush` alone showed no price for them (BRO-10235). */
function anyRush(row) {
  const { rush, digitalRush } = row || {};
  if (!rush || !digitalRush) return rush || digitalRush || null;
  return (digitalRush.price ?? Infinity) < (rush.price ?? Infinity) ? digitalRush : rush;
}

const ACCESS_LABELS = new Set([...ACCESS_PROGRAM_NAMES].map(programLabel));
/** True for a stored or a printed access program name. */
const isAccessLabel = (name) => ACCESS_PROGRAM_NAMES.has(name) || ACCESS_LABELS.has(name);

module.exports = { anyRush, tidyRush, isAccessLabel, programLabel, mapSpecialToSpecialLottery, isAccessProgram, ACCESS_PROGRAM_NAMES };
