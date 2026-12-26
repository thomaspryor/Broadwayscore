'use strict';
// BRO-9330 step 3: at close, say which of the card's landings carried a review receipt.
//
// land.yml writes every landing to data/audit/landings.jsonl with receipt=present|missing|
// not-required (scripts/review-receipt.js). Nothing read it per card, so a card could close
// with code that landed unreviewed and nobody saw it (9 project-thread landings Dec 13-14).
// Advisory only (rule 19): the Done gate prints this; it never refuses.

const path = require('path');

const LEDGER = path.join('data', 'audit', 'landings.jsonl');

// The repo this script lives in, whatever the caller's cwd.
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Reuses landings-ledger.js's parser. Prefers origin/main's copy (land.yml appends there,
// so a branch checkout's file is behind right after a land), else the file on disk.
function readLandings(repoDir = REPO_ROOT) {
  const { parseLandings, readLandings: readDisk } = require('./landings-ledger.js');
  let fromMain = [];
  try {
    const text = require('child_process').execFileSync('git', ['show', `origin/main:${LEDGER}`],
      { cwd: repoDir, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 });
    fromMain = parseLandings(text);
  } catch { /* no origin/main here: disk only */ }
  let fromDisk = [];
  try { fromDisk = readDisk(repoDir).rows || []; } catch { /* absent */ }
  return fromMain.length >= fromDisk.length ? fromMain : fromDisk;
}

// A landing belongs to a card when its branch names the card: land/bro-9330-x,
// land/job/linear-BRO-9330-abc, land/codex-bro-9330. "bro-93301" is a different card.
function landingsForCard(identifier, rows) {
  const m = /^([A-Za-z]+)-(\d+)$/.exec(String(identifier || ''));
  if (!m) return [];
  const re = new RegExp(`(?:^|[^a-z0-9])${m[1]}-?${m[2]}(?![0-9])`, 'i');
  return (rows || []).filter((r) => r && typeof r.branch === 'string' && re.test(r.branch));
}

function landingReceiptNote(identifier, rows) {
  const mine = landingsForCard(identifier, rows);
  if (!mine.length) return null;
  const missing = mine.filter((r) => r.receipt === 'missing' || r.receipt === 'malformed');
  const present = mine.filter((r) => r.receipt === 'present').length;
  const small = mine.filter((r) => r.receipt === 'not-required').length;
  const unknown = mine.length - present - small - missing.length;
  const summary = `${mine.length} landing(s): ${present} with a review receipt, ${small} too small to need one, ${missing.length} without`
    + (unknown ? `, ${unknown} not checked by land.yml` : '');
  if (!missing.length) return { warn: false, text: `landings (BRO-9330): ${summary}.` };
  const names = [...new Set(missing.map((r) => r.branch))].slice(0, 5).join(', ');
  return {
    warn: true,
    text: `landings (BRO-9330, advisory): ${summary} (${names}). The review for those was never recorded on the landed commit: `
      + 'say in the Outcome which checks ran for them (ship-check, plan-review, second-opinion), or run them now if they did not.',
  };
}

module.exports = { readLandings, landingsForCard, landingReceiptNote, LEDGER };

// CLI: node scripts/lib/card-landings.js BRO-N  (prints the close-time note)
if (require.main === module) {
  const id = process.argv[2];
  const note = landingReceiptNote(id, readLandings());
  console.log(note ? note.text : `landings: none recorded for ${id}`);
}
