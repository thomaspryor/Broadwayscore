/**
 * Append-only ledger of cross-market reroutes (data/audit/market-misroutes.json).
 * Kept out of market-routing.js, which is pure (no filesystem I/O). Callers pass
 * recordMarketMisroute as resolveWriteTarget's `recordMisroute`. BRO-2110.
 */
const fs = require('fs');
const path = require('path');

const MARKET_MISROUTES_PATH = path.join(__dirname, '..', '..', 'data', 'audit', 'market-misroutes.json');

// BRO-4688: the daily DTLI pass re-reports the same ~500 reroutes, so a 500-row
// cap with a fresh timestamp per report rotated the whole file every day and
// concurrent runs could not merge it (autostash-conflict rows). A reroute is
// recorded once; the cap leaves room above the recurring set (~508 rows on
// 2026-12-23). If that set ever outgrows the cap, the daily rotation returns.
const MAX_ROWS = 2000;

// Compared as serialized, so undefined fields match rows read back from disk.
function identity({ recordedAt, ...fields }) {
  return JSON.stringify(Object.entries(fields).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)));
}

// Never throws: an audit write failure must not abort a write batch.
function recordMarketMisroute(entry, ledgerPath = MARKET_MISROUTES_PATH) {
  try {
    const dir = path.dirname(ledgerPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    let list = [];
    if (fs.existsSync(ledgerPath)) {
      try { list = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')); } catch {}
      if (!Array.isArray(list)) list = [];
    }
    const id = identity(entry);
    if (list.some((row) => row && identity(row) === id)) return;
    list.push({ recordedAt: new Date().toISOString(), ...entry });
    if (list.length > MAX_ROWS) list = list.slice(-MAX_ROWS);
    fs.writeFileSync(ledgerPath, JSON.stringify(list, null, 2));
  } catch { /* audit write must not abort batch */ }
}

module.exports = { recordMarketMisroute, MARKET_MISROUTES_PATH, MAX_ROWS };
