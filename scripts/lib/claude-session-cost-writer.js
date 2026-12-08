'use strict';

/**
 * claude-session-cost-writer.js (BRO-5671): the only writer of data/audit/claude-session-cost.jsonl,
 * used by scripts/record-claude-session-cost.js. Kept out of claude-session-cost.js so the readers
 * (validate-data.js, board-numbers.js) carry no write path into data/audit.
 */

const fs = require('fs');
const path = require('path');
const { validateRow, ledgerPath } = require('./claude-session-cost.js');

/**
 * One (date, session) recorded twice: the newer row wins, but an empty origin does not erase the
 * older one and cards are unioned (BRO-9029). Shared by appendRows and the land-time merge driver
 * (merge-keyed-jsonl.js), so a rebase cannot undo what the writer keeps.
 */
function combineSameKey(older, newer) {
  return {
    ...newer,
    origin: (newer && newer.origin) || (older && older.origin) || '',
    cards: [...new Set([...(older && Array.isArray(older.cards) ? older.cards : []), ...(newer && Array.isArray(newer.cards) ? newer.cards : [])])].sort(),
  };
}

/**
 * Append rows (validated). One row per (date, session): a re-run the same day replaces that
 * day's row for the session instead of adding a second one. -> { written, replaced }.
 */
function appendRows(newRows, { file = ledgerPath(), fsImpl = fs } = {}) {
  for (const r of newRows) {
    const problems = validateRow(r);
    if (problems.length) throw new Error(`refusing invalid ledger row for ${r && r.session}: ${problems.join('; ')}`);
  }
  let existing = '';
  try { existing = fsImpl.readFileSync(file, 'utf8'); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
  const keyOf = (r) => `${r.date}\u0000${r.session}`;
  const incoming = new Map(newRows.map((r) => [keyOf(r), r]));
  let replaced = 0;
  const kept = [];
  for (const raw of existing.split('\n')) {
    if (!raw.trim()) continue;
    let row = null;
    try { row = JSON.parse(raw); } catch { /* keep unparseable lines as-is so validate-data reports them */ }
    if (row && incoming.has(keyOf(row))) {
      // BRO-9029: a same-day re-record (e.g. a trimmed get_session copy) must not wipe what the
      // earlier row knew: keep its origin when the new one is empty, and union the cards.
      incoming.set(keyOf(row), combineSameKey(row, incoming.get(keyOf(row))));
      replaced += 1; continue;
    }
    kept.push(raw);
  }
  const lines = [...kept, ...[...incoming.values()].map((r) => JSON.stringify(r))];
  fsImpl.mkdirSync(path.dirname(file), { recursive: true });
  fsImpl.writeFileSync(file, `${lines.join('\n')}\n`);
  return { written: incoming.size, replaced };
}

module.exports = { appendRows, combineSameKey };
