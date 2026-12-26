'use strict';

const { parseDate } = require('./date-utils');
const PREFIX = 'Cross-show URL collision (catch-all revival):';

// A publication date belongs to one shared URL, even when only one copy has it.
// Require complete windows and agreement across all dates before using it.
function chooseCatchAllRevival(candidates) {
  const dated = candidates.filter(c => c.publishDate);
  const ordered = [...candidates].filter(c => c.openingDate && parseDate(c.openingDate))
    .sort((a, b) => parseDate(b.openingDate) - parseDate(a.openingDate));
  if (ordered.length < 2) return null;
  if (!dated.length) return { showId: ordered[0].showId, note: `${PREFIX} no date/signal available, defaulting to most recent production ${ordered[0].showId}` };
  const windows = candidates.map(c => ({ ...c, start: parseDate(c.openingDate), end: parseDate(c.closingDate) }));
  if (windows.some(c => !c.start || !c.end || c.end < c.start)) return null;
  const winners = new Set();
  for (const c of dated) {
    const date = parseDate(c.publishDate);
    if (!date) return null;
    const matches = new Set(windows.filter(w => date >= w.start && date <= w.end).map(w => w.showId));
    if (matches.size !== 1) return null;
    winners.add([...matches][0]);
  }
  if (winners.size !== 1) return null;
  const showId = [...winners][0];
  return { showId, note: `${PREFIX} publish date matches production window ${showId}` };
}
module.exports = { chooseCatchAllRevival };
