'use strict';

// Keep the existing pagination helper independent of the other dashboard
// providers. A ticket-only report must not need their credentials.
/** Every ticket order from `fromIso` to now, in windows Impact accepts, without duplicates. */
async function gatherOrders(fromIso, now, { fetchRange = require('../affiliate-stats').fetchImpactActionsRange } = {}) {
  const DAY = 864e5; const stop = now.getTime() + DAY; const byId = new Map();
  const get = async (a, b) => {
    const rows = await fetchRange(new Date(a), new Date(b), { timeoutMs: 60000 });
    // The API gives one page and no total. A round hundred may be a full page: ask again in halves.
    if (rows.length >= 100 && rows.length % 100 === 0 && b - a > DAY) { const m = a + Math.round((b - a) / 2 / DAY) * DAY; await get(a, m); await get(m, b); return; }
    if (rows.length >= 100 && rows.length % 100 === 0) throw new Error('incomplete'); // one day still fills a page
    for (const r of rows) byId.set(r.Id, r);
  };
  for (let t = Date.parse(`${fromIso}T00:00:00Z`); t < stop; t += 30 * DAY) await get(t, Math.min(t + 30 * DAY, stop));
  if (!byId.size) throw new Error('no orders');
  return [...byId.values()];
}

module.exports = { gatherOrders };
