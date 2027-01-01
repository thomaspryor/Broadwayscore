'use strict';
/**
 * BRO-9575: a feed added to the outlet-listing poller only sees new items. The poller reads each feed's recent
 * items, so months of reviews published before the feed was added are never fetched (theaterscene.com was added
 * by BRO-7435 in Nov 2026; its 37 May-Nov reviews were never ingested). The ledger names, for every outlet+host
 * the poller reads, how its history was filled. A feed with no ledger row fails scripts/lib/outlet-feed-backfill.test.mjs,
 * so adding one forces the backfill (outlet census for that host, or a lookback run) to be recorded in the same change.
 *
 * Ledger: data/audit/outlet-feed-backfill.json  { entries: { "<outletId>|<host>": { via, at, note? } } }
 *   via "baseline"  hosts already read when the ledger was created (2026-12-19); not individually verified
 *   via "census"    outlet census (scripts/outlet-census.js) enumerates this host since --since, gaps ingested
 *   via "lookback"  poller run with --lookback-days covering the feed's life (cite the run in note)
 *   via "replay"    recorded misses already held in the corpus, replayed through the new feed filters;
 *                   note must state the scope and any unresolved live read (not a complete archive backfill)
 *   via "n/a"       a feed that carries no history to miss (note says why)
 */
const fs = require('fs');
const path = require('path');

const LEDGER_PATH = path.join(__dirname, '..', '..', 'data', 'audit', 'outlet-feed-backfill.json');
const VIAS = new Set(['baseline', 'census', 'lookback', 'replay', 'n/a']);

function hostOf(u) {
  try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; }
}

/** A sitemap config's address is built per run; its host is what the ledger records. */
function templateUrls(c) {
  if (typeof c.urlTemplate !== 'function') return [c.urlTemplate];
  const year = new Date().getFullYear(); // the poller reads this year and last; a throw must surface, not hide the feed
  return [c.urlTemplate(year), c.urlTemplate(year - 1)];
}

/** Every "<outletId>|<host>" key the poller reads: each strategy config's url, urlTemplate and extraUrls. */
function feedKeys(configs) {
  const keys = new Set();
  for (const [outletId, c] of Object.entries(configs || {})) {
    if (!c || typeof c !== 'object') continue;
    const urls = [c.url, c.apiBase, ...templateUrls(c), ...(c.extraUrls || []).map((e) => (typeof e === 'string' ? e : e && e.url))];
    for (const u of urls) { const h = u && hostOf(u); if (h) keys.add(`${outletId}|${h}`); }
  }
  return [...keys].sort();
}

function loadLedger(file = LEDGER_PATH) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).entries || {};
}

/** Keys the poller reads that the ledger does not record, plus ledger rows with a bad shape. */
function ledgerProblems(configs, entries) {
  const missing = feedKeys(configs).filter((k) => !entries[k]);
  const malformed = Object.entries(entries)
    .filter(([, e]) => !e || !VIAS.has(e.via) || !/^\d{4}-\d{2}-\d{2}$/.test(String(e.at || '')) || (e.via !== 'baseline' && !e.note && e.via !== 'census'))
    .map(([k]) => k);
  return { missing, malformed };
}

module.exports = { feedKeys, ledgerProblems, loadLedger, hostOf, LEDGER_PATH, VIAS };
