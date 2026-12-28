'use strict';
/**
 * Guards for draining user_show_stubs and unmatched_imports (BRO-4525).
 *
 * Any signed-in user can insert a stub row with a title and mezz_prod_id of
 * their choosing, so the nightly drain must not trust the row: the id must not
 * already belong to a catalog entry, and it must be the id our own code gives
 * the production it names (buildDiarySlug). The database checks the shape
 * (20261224b_visitor_table_limits.sql); only the drain knows the real title.
 * (Deleting stale unresolved stubs was tried and rejected: a Mezzanine error
 * body looks like "no production", and the stub is the only metadata a user's
 * reviews/watchlist rows have for that id.)
 */
const { buildDiarySlug } = require('./mezzanine-classify');

/** True when the stub's id already names a shows.json / diary-shows.json entry. */
function isStubIdClaimed(row, usedSlugs) {
  return usedSlugs.has(row.id);
}

/** True when the stub's id is the one our code builds for the fetched production. */
function stubIdMatchesProduction(row, entry) {
  return row.id === buildDiarySlug(entry.title, entry.category, entry.mezzanineId, new Set());
}

/**
 * Up to `limit` rows, taken one account at a time in turn, so one account with
 * a long queue cannot keep everyone else's rows out of tonight's batch. Rows
 * keep their order within an account.
 */
function takeFairly(rows, ownerKey, limit) {
  const queues = new Map();
  for (const r of rows) {
    const k = r[ownerKey];
    if (!queues.has(k)) queues.set(k, []);
    queues.get(k).push(r);
  }
  const out = [];
  for (let i = 0; out.length < limit; i++) {
    let took = false;
    for (const q of queues.values()) {
      if (i < q.length && out.length < limit) { out.push(q[i]); took = true; }
    }
    if (!took) break;
  }
  return out;
}

module.exports = { isStubIdClaimed, stubIdMatchesProduction, takeFairly };
