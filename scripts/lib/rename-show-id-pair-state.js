'use strict';

const { marketSuffixMismatch } = require('./show-id-market-suffix.js');

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)';
const RUN_WINDOW_ID_RE = new RegExp(`-${MONTH}-${MONTH}-`);
const RUN_WINDOW_TITLE_RE = new RegExp(`\\(${MONTH}[a-z]*\\s*[-–]\\s*${MONTH}[a-z]*\\)\\s*$`, 'i');

/**
 * Where one pair stands in a shows.json: 'pending' (old row, title matches),
 * 'resume' (already renamed: new row with the old id in aliases), or a problem.
 */
function pairState(pair, shows) {
  const oldRow = shows.find((s) => s && s.id === pair.oldId);
  const newRow = shows.find((s) => s && s.id === pair.newId);
  const row = newRow || oldRow;
  if (!row) return { problem: `${pair.oldId}: no row under the old or the new id` };
  const reappeared = Boolean(oldRow && newRow && Array.isArray(newRow.aliases) && newRow.aliases.includes(pair.oldId));
  if (oldRow && newRow && !reappeared) return { problem: `${pair.oldId}: both ${pair.oldId} and ${pair.newId} rows exist (a merge, not a rename)` };
  if (row.title !== pair.expectTitle) return { problem: `${pair.oldId}: title is "${row.title}", batch expected "${pair.expectTitle}"` };
  const oldYear = pair.oldId.match(/^(.*)-(\d{4})$/);
  const newYear = pair.newId.match(/^(.*)-(\d{4})$/);
  const yearCorrection = oldYear && newYear && oldYear[1] === newYear[1] && oldYear[2] !== newYear[2] &&
    typeof row.openingDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.openingDate) &&
    row.openingDate.slice(0, 4) === newYear[2];
  // BRO-9689: an id minted from a TodayTix run window ("Degenerates (Dec-Jan)"). Only when the row's
  // recorded pre-normalisation title carries a month range too, so a real title is never "cleaned".
  const runWindowRemoval = RUN_WINDOW_ID_RE.test(pair.oldId) && !RUN_WINDOW_ID_RE.test(pair.newId) &&
    RUN_WINDOW_TITLE_RE.test(String(row.titleNormalizedFrom || ''));
  if (!yearCorrection && !runWindowRemoval && !marketSuffixMismatch({ id: pair.oldId, category: row.category })) return { problem: `${pair.oldId}: id already agrees with category ${row.category}; nothing to fix` };
  if (marketSuffixMismatch({ id: pair.newId, category: row.category })) return { problem: `${pair.newId}: would still disagree with category ${row.category}` };
  if (reappeared) {
    if (oldRow.title !== pair.expectTitle) return { problem: `${pair.oldId}: re-added old row is titled "${oldRow.title}", batch expected "${pair.expectTitle}"` };
    return { state: 'reappeared', row };
  }
  if (newRow) {
    if (!Array.isArray(newRow.aliases) || !newRow.aliases.includes(pair.oldId)) return { problem: `${pair.newId}: row exists without ${pair.oldId} in aliases (not a resumable rename)` };
    return { state: 'resume', row };
  }
  return { state: 'pending', row };
}

module.exports = { pairState };
