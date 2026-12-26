#!/usr/bin/env node
'use strict';
// BRO-9044: read-only report of named review files stamped duplicateOf an --unknown sibling, with the
// reason the existing direction heal (duplicate-direction-heal.js) refuses to flip each one.
// Cloud use: node scripts/cloud-run-script.js --review-texts scripts/lib/duplicate-unknown-keeper-report.js [--show=ID] [--json]
// Prints counts only plus file names (no review text). Never writes.
const fs = require('fs');
const path = require('path');
const { explainFlipVeto } = require('./duplicate-direction-heal');
const { isPlausiblePersonName } = require('./byline-recovery');
const { exitFlushed } = require('./exit-flushed');

const TEXTS = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', '..', 'data', 'review-texts');

function classify(records) {
  const byFile = new Map(records.map((r) => [r.file, r.data]));
  const rows = [];
  for (const { file, data } of records) {
    if (!data || typeof data.duplicateOf !== 'string' || !/--unknown\.json$/.test(data.duplicateOf)) continue;
    if (/--unknown\.json$/.test(file)) continue;
    const winner = byFile.get(data.duplicateOf);
    const named = isPlausiblePersonName(String(data.criticName || '').trim());
    // The real heal (findDirectionFlips) skips a pair whose winner points back at the loser; that case
    // belongs to fix-circular-duplicate-pairs.js, so report it separately instead of calling it FLIPPABLE.
    const veto = !winner ? 'winner-missing' : winner.duplicateOf === file ? 'mutual-pair' : explainFlipVeto(data, winner);
    const nm = String(data.criticName || '').trim();
    const detail = {
      flags: ['wrongProduction', 'wrongShow', 'isNonReview'].filter((k) => data[k]).concat(data.contentTier ? [`tier:${data.contentTier}`] : [], data.rejectionReason ? ['rej:' + String(data.rejectionReason).slice(0, 40)] : []),
      loserLen: String(data.fullText || '').length, winnerLen: winner ? String(winner.fullText || '').length : null,
      loserScore: data.assignedScore ?? (data.llmScore && data.llmScore.score) ?? null, winnerScore: winner ? (winner.assignedScore ?? (winner.llmScore && winner.llmScore.score) ?? null) : null,
      winnerName: winner ? winner.criticName || null : null, nameInWinnerText: !!(winner && nm && String(winner.fullText || '').toLowerCase().includes(nm.toLowerCase())),
    };
    rows.push({ file, winner: data.duplicateOf, named, veto: veto === null ? 'FLIPPABLE' : veto, detail });
  }
  return rows;
}

// BRO-9044: field-edit actions (with real oldValues, no review text) that reverse each FLIPPABLE pair,
// the CI-plan equivalent of heal-duplicate-of-direction.js --fix. Loser (named) becomes canonical; the
// Unknown winner points at it. Order matters: clear the loser's pointer before the winner sets its own.
function sameArticleUrl(u) {
  return String(u || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
}

function buildFlipActions(show, records, issue) {
  const byFile = new Map(records.map((r) => [r.file, r.data]));
  const nv = (v) => (v === undefined ? null : v);
  const out = [];
  const claimed = new Set();
  for (const row of classify(records).sort((a, b) => a.file.localeCompare(b.file))) {
    if (row.veto !== 'FLIPPABLE') continue;
    const L = byFile.get(row.file); const W = byFile.get(row.winner);
    // Skip what a field-edit plan cannot reverse safely: a different url (not the same article), a text-level
    // duplicate pointer the cycle walk would refuse, or a winner another named file already claimed.
    // BRO-9161: same article = same url after dropping protocol, www, query and trailing slash (the BRO-9044 skips were
    // http vs https and a utm tail). duplicateTextOf pointing at this very twin is cleared too (clear-only field); one
    // pointing at any other file is left alone.
    if (!L.url || sameArticleUrl(L.url) !== sameArticleUrl(W.url) || (L.duplicateTextOf != null && L.duplicateTextOf !== row.winner) || claimed.has(row.winner)) continue;
    claimed.add(row.winner);
    const mk = (file, field, oldValue, newValue, description) => ({ type: 'review-field-edit', file: `${show}/${file}`, field, oldValue: nv(oldValue), newValue, description });
    const why = `${issue}: ${row.file} carries the named byline, ${row.winner} is the Unknown twin of the same url; pointer reversed so the named critic is published (same effect as heal-duplicate-of-direction.js)`;
    out.push(mk(row.file, 'duplicateClearReason', L.duplicateClearReason, why, `${issue}: record why the pointer is cleared so it is kept.`));
    out.push(mk(row.file, 'duplicateOf', L.duplicateOf, null, `${issue}: named file becomes canonical.`));
    // duplicateReason is not clearable by a plan (the write guard restores it); it is inert once duplicateOf is null.
    if (L.duplicateTextOf != null) out.push(mk(row.file, 'duplicateTextOf', L.duplicateTextOf, null, `${issue}: text-level pointer to the Unknown twin dropped so the named file stays canonical.`));
    if (L._duplicateOfCleared != null) out.push(mk(row.file, '_duplicateOfCleared', L._duplicateOfCleared, null, `${issue}: drop stale legacy clear note.`));
    out.push(mk(row.winner, 'duplicateOf', W.duplicateOf, row.file, `${issue}: Unknown twin becomes the duplicate of the named file.`));
  }
  return out;
}

function main(argv) {
  const only = (argv.find((a) => a.startsWith('--show=')) || '').slice(7);
  if (!fs.existsSync(TEXTS)) { console.error(`ERROR: review texts dir not found: ${TEXTS}`); return 1; }
  const all = [];
  let scanned = 0;
  let unreadable = 0;
  for (const show of fs.readdirSync(TEXTS)) {
    if (only && show !== only) continue;
    const dir = path.join(TEXTS, show);
    let names;
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { unreadable++; continue; }
    scanned++;
    const records = [];
    for (const f of names) { try { records.push({ file: f, data: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }); } catch { unreadable++; } }
    for (const r of classify(records)) all.push({ show, ...r });
  }
  if (only && scanned === 0) { console.error(`ERROR: show not found in ${TEXTS}: ${only}`); return 1; }
  if (argv.includes('--plan-actions')) {
    const issue = (argv.find((a) => a.startsWith('--issue=')) || '--issue=BRO-9044').slice(8);
    const acts = [];
    for (const show of fs.readdirSync(TEXTS)) {
      if (only && show !== only) continue;
      const dir = path.join(TEXTS, show);
      let names; try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { continue; }
      const records = [];
      for (const f of names) { try { records.push({ file: f, data: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }); } catch { /* skip */ } }
      acts.push(...buildFlipActions(show, records, issue));
    }
    console.log(JSON.stringify(acts));
    return 0;
  }
  // BRO-9161: advisory rise alert. FLIPPABLE = a named file the heal could safely promote; a rise over the stored
  // baseline means a writer is creating new Unknown-keeper pairs again. Exit 1 on a rise (workflow is continue-on-error).
  const baselineArg = argv.find((a) => a.startsWith('--baseline='));
  if (baselineArg) {
    if (only) { console.error('ERROR: --baseline cannot be combined with --show (a one-show count is not the corpus count)'); return 1; }
    const flippable = all.filter((r) => r.veto === 'FLIPPABLE').length;
    const file = baselineArg.slice(11);
    let base = null;
    try {
      base = JSON.parse(fs.readFileSync(file, 'utf8')).flippable;
      if (!Number.isFinite(base)) { console.error(`ERROR: baseline ${file} has no numeric flippable; fix or delete it`); return 1; }
    } catch (e) {
      if (!e || e.code !== 'ENOENT') { console.error(`ERROR: cannot read baseline ${file}: ${e && e.message}`); return 1; }
    }
    const out = { flippable, total: all.length, at: new Date().toISOString() };
    console.log(`unknown-keeper FLIPPABLE ${flippable} (baseline ${base == null ? 'none' : base}), total ${all.length}`);
    const rose = base != null && flippable > base;
    if (rose) {
      const msg = `Unknown-keeper pairs rose: ${flippable} fixable now vs baseline ${base}. A writer is crowning outlet--unknown files again (BRO-9161). List: node scripts/lib/duplicate-unknown-keeper-report.js`;
      console.log(`::warning::${msg}`);
      if (process.env.GITHUB_STEP_SUMMARY) { try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- WARNING: ${msg}\n`); } catch { /* summary is best effort */ } }
    }
    if (base == null || flippable < base || argv.includes('--update-baseline')) fs.writeFileSync(file, JSON.stringify({ ...out }, null, 2) + '\n');
    return rose ? 1 : 0;
  }
  const json = argv.includes('--json');
  const info = json ? console.error : console.log; // keep stdout a pure JSON document under --json
  const tally = {};
  for (const r of all) {
    const key = `${r.veto}${r.named ? '' : ' (name not plausible)'}`;
    tally[key] = (tally[key] || 0) + 1;
  }
  info(`shows scanned ${scanned}, unreadable entries skipped ${unreadable}`);
  info(`total ${all.length}`);
  for (const [k, v] of Object.entries(tally).sort((a, b) => b[1] - a[1])) info(`${String(v).padStart(4)}  ${k}`);
  if (json) console.log(JSON.stringify(all));
  else for (const r of all) console.log(`${r.veto}\t${r.show}/${r.file}`);
  return 0;
}

if (require.main === module) exitFlushed(main(process.argv.slice(2)));
module.exports = { classify, buildFlipActions };
