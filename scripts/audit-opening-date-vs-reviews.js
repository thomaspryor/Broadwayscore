#!/usr/bin/env node
/**
 * audit-opening-date-vs-reviews.js (BRO-5156)
 *
 * Lists shows whose stored openingDate is later than the date most of their
 * critics reviewed them. A too-late date makes the ingest anticipatory gate
 * hold real first-night reviews back as "pre-opening posts" (Hercules WE 2025:
 * stored 2025-07-10, press night 2025-06-24, five reviews dropped).
 * Decision logic: scripts/lib/opening-date-contradiction.js.
 *
 * Report only: it never edits shows.json. For each flagged show, confirm press
 * night against Playbill / IBDB / a dated first-night review, then fix the date
 * with a data-edit pending-fix plan (template data/pending-fixes/bro-5156.json);
 * the rebuild then releases the held reviews. If the early reviews belong to a
 * different run, flag them wrongProduction instead, or record the decision with
 * --ack (an ack covers that stored date only; editing the date re-checks it).
 *
 * BRO-8955 mirror: also lists (advisory, not in --strict) shows whose stored
 * openingDate is the previews start / has no source while reviews from 2+
 * outlets all land 5+ days later (Bigfoot Ripped My Dog In Half: stored
 * 2026-11-20, press night 2026-12-02), which sends the opening-night watcher
 * to the wrong night.
 *
 * BRO-10089: also lists (advisory) shows that 2+ outlets naming the venue reviewed more
 * than 3 days before the stored opening, outside any preview period.
 *
 * The daily health check runs the same scan ("Data quality: opening date vs
 * review dates").
 *
 * Usage:
 *   node scripts/audit-opening-date-vs-reviews.js            # report, exit 0
 *   node scripts/audit-opening-date-vs-reviews.js --json
 *   node scripts/audit-opening-date-vs-reviews.js --strict   # exit 1 when any unacked
 *   node scripts/audit-opening-date-vs-reviews.js --ack=<show-id> --ack-note="<why>"
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const {
  ACK_PATH,
  loadAcks,
  addAck,
  isAcked,
  findOpeningDateContradiction,
  findOpeningDateTooEarly,
  findReviewsBeforeOpening,
  scanReviewsBeforeOpening,
  readShowReviewFiles,
  scanOpeningDateContradictions,
  scanOpeningDateTooEarly,
} = require('./lib/opening-date-contradiction');

const ROOT = path.join(__dirname, '..');
const SHOWS_PATH = path.join(ROOT, 'data', 'shows.json');
const REVIEW_TEXTS = path.join(ROOT, 'data', 'review-texts');

const USAGE = `audit-opening-date-vs-reviews.js: shows whose stored openingDate is later than their review cluster (BRO-5156).

  node scripts/audit-opening-date-vs-reviews.js            report (exit 0)
  node scripts/audit-opening-date-vs-reviews.js --json     machine-readable
  node scripts/audit-opening-date-vs-reviews.js --strict   exit 1 when any unacked show is flagged
  node scripts/audit-opening-date-vs-reviews.js --ack=<show-id> --ack-note="<why>"`;

function loadShows() {
  const raw = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
  return Array.isArray(raw) ? raw : (raw.shows || []);
}

function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) { console.log(USAGE); return; }
  const arg = (name) => (argv.find((a) => a.startsWith(`--${name}=`)) || '').slice(name.length + 3) || null;

  if (argv.includes('--ack') || argv.includes('--ack-note')) {
    console.error('[audit-opening-date-vs-reviews] use --ack=<show-id> --ack-note="<why>" (with =)');
    process.exit(2);
  }
  if (!fs.existsSync(REVIEW_TEXTS)) {
    console.error('[audit-opening-date-vs-reviews] data/review-texts missing: run ./scripts/setup-local-data.sh');
    process.exit(2);
  }
  const shows = loadShows();
  const acks = loadAcks();

  const ackId = arg('ack');
  if (ackId) {
    const show = shows.find((s) => s.id === ackId);
    const files = show ? readShowReviewFiles(REVIEW_TEXTS, show.id) : [];
    // A show can be flagged for more than one reason: ack the first one still open.
    const finding = show && [findOpeningDateContradiction, findOpeningDateTooEarly, findReviewsBeforeOpening]
      .map((find) => find(show, files)).filter(Boolean).sort((a, b) => Number(isAcked(a, acks)) - Number(isAcked(b, acks)))[0];
    if (!finding) {
      console.error(`[audit-opening-date-vs-reviews] ${ackId} is not flagged; nothing to ack (openings under 7 days old are not scanned yet, BRO-7895)`);
      process.exit(2);
    }
    const next = addAck(acks, finding, arg('ack-note') || '', new Date().toISOString());
    fs.mkdirSync(path.dirname(ACK_PATH), { recursive: true });
    fs.writeFileSync(ACK_PATH, JSON.stringify(next, null, 2) + '\n');
    console.log(`acked ${ackId} @ ${finding.openingDate}`);
    return;
  }

  const { flagged, acked } = scanOpeningDateContradictions(shows, REVIEW_TEXTS, acks);
  // BRO-8955: the too-EARLY mirror. Advisory: listed, never counted by --strict.
  const tooEarly = scanOpeningDateTooEarly(shows, REVIEW_TEXTS, acks);
  // BRO-10089: 2+ critics at this venue wrote 3+ days before the stored opening. Advisory too.
  const before = scanReviewsBeforeOpening(shows, REVIEW_TEXTS, acks);
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ flagged, acked, tooEarly, before }, null, 2));
  } else {
    for (const f of flagged) {
      console.log(`${f.id}: stored ${f.openingDate} (${f.openingDateSource || 'no source'}), press night ${f.pressNight}, ${f.earlyOutlets}/${f.outlets} outlets early`);
    }
    console.log(`${flagged.length} flagged, ${acked.length} acked`);
    for (const f of tooEarly.flagged) {
      console.log(`TOO EARLY (advisory) ${f.id}: stored ${f.openingDate} (${f.reason}, ${f.openingDateSource || 'no source'}), first review ${f.firstReview} (+${f.gapDays}d), ${f.outlets} outlets`);
    }
    for (const f of before.flagged) {
      console.log(`REVIEWED BEFORE OPENING (advisory) ${f.id}: stored ${f.openingDate} (${f.openingDateSource || 'no source'}), first review ${f.pressNight}, ${f.outlets} outlets`);
    }
    console.log(`${before.flagged.length} reviewed before opening (advisory), ${before.acked.length} acked`);
    console.log(`${tooEarly.flagged.length} too-early flagged (advisory), ${tooEarly.acked.length} acked`);
  }
  if (argv.includes('--strict') && flagged.length > 0) process.exit(1);
}

main();
