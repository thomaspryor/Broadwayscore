/**
 * One BroadwayWorld all-time row describes one run or one season. Its gross,
 * performances and attendance are only true together (BRO-10275): taking a
 * separate maximum per column joined Macbeth's 2022 Longacre gross to the 2013
 * Barrymore performances and seats. Rows are therefore chosen whole, by gross.
 */
const SAME_GROSS_DOLLARS = 1; // BroadwayWorld rounds to whole dollars

/**
 * @param {{gross:?number, performances:?number, attendance:?number}|null|undefined} held
 * @param {{gross:?number, performances:?number, attendance:?number}} incoming
 * @param {{ preferIncomingOnTie?: boolean }} [opts] a tie is the same row seen
 *   again: a later scrape repairs what is stored, while inside one run the
 *   first page read (the lifetime page) stays.
 * @returns the larger-gross row, whole. A figure the winner lacks is filled from the other row.
 */
function pickAllTimeRow(held, incoming, { preferIncomingOnTie = false } = {}) {
  if (!held) return { ...incoming };
  const diff = (incoming.gross || 0) - (held.gross || 0);
  const takeIncoming = Math.abs(diff) <= SAME_GROSS_DOLLARS
    ? preferIncomingOnTie && incoming.gross != null
    : diff > 0;
  const [win, other] = takeIncoming ? [incoming, held] : [held, incoming];
  return {
    gross: win.gross ?? other.gross ?? null,
    performances: win.performances ?? other.performances ?? null,
    attendance: win.attendance ?? other.attendance ?? null,
  };
}

module.exports = { pickAllTimeRow };
