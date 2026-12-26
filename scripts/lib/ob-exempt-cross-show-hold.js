'use strict';
// BRO-8524: the Off-Broadway wrong_production carve-out (BRO-8093) records an ensemble verdict but
// never applies the flag. When the same URL is also held by ANOTHER show, the review belongs to that
// show's production and the carve-out leaves it live and scored under the wrong one (the Old Vic
// Telegraph review sat live under the PAC NYC A Christmas Carol). This finds those rows.
const fs = require('fs');
const path = require('path');

function normUrl(u) { return String(u || '').replace(/[?#].*$/, '').replace(/\/$/, '').toLowerCase(); }

// entries: [{ show, file, data }]. Returns the unflagged ob-exempt wrong_production files whose URL
// another show also holds, with the holders.
function findObExemptCrossShowHolds(entries) {
  const byUrl = new Map();
  for (const e of entries) {
    const u = normUrl(e.data && e.data.url);
    if (!u) continue;
    if (!byUrl.has(u)) byUrl.set(u, new Set());
    byUrl.get(u).add(e.show);
  }
  const hits = [];
  for (const e of entries) {
    const d = e.data || {};
    if (d.rejectionReason !== 'wrong_production' || d.rejectionFlagNotApplied !== 'ob-exempt') continue;
    if (d.wrongProduction === true || d.wrongShow === true) continue;
    if (!(d.rejectionAgreeCount >= 2)) continue;
    const holders = [...(byUrl.get(normUrl(d.url)) || [])].filter((s) => s !== e.show);
    if (holders.length) hits.push({ show: e.show, file: e.file, holders });
  }
  return hits;
}

function loadEntries(root) {
  const out = [];
  for (const show of fs.readdirSync(root)) {
    const dir = path.join(root, show);
    let st; try { st = fs.statSync(dir); } catch { continue; }
    if (!st.isDirectory()) continue;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      try { out.push({ show, file, data: JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) }); } catch { /* skip */ }
    }
  }
  return out;
}

module.exports = { findObExemptCrossShowHolds, loadEntries, normUrl };
