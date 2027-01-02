#!/usr/bin/env node
'use strict';
/**
 * copy-multishow-section.js (BRO-5325): file a show's section of a multi-review
 * column stored under another show into that show's own row. Rules:
 * scripts/lib/multishow-section-copy.js. Allowlisted for approved-fix
 * run-script plans; one copy per action.
 *
 *   node scripts/copy-multishow-section.js --from=<show>/<file>.json --to-show=<showId> \
 *     --expect-start=First_four_words --expect-end=last_four_words [--apply]
 *
 * Columns with no venue boxes (an NYT piece reviewing two shows): add
 * --method=markers. The section is then cut from the stored text between the
 * two markers (each must occur exactly once), and --own-start / --own-end cut
 * the source row down to ITS section too, so neither row scores the other
 * show's verdict (BRO-5924). Both rows are queued for a rescore.
 *
 * Held trim (BRO-6736): when the --to-show row is already this article's split
 * parent naming the --from show as its child (the fan-out split it, but the
 * --from slot already held the whole article), only the --from row is cut to
 * its --own-start/--own-end section; the target is not written. An automated
 * wrong-show/production verdict naming the target show, or an automated
 * round-up flag, was read off the whole article and is retired with the trim.
 *
 * --dir=<review-texts root> and --shows=<shows.json> point it at fixtures
 * (scripts/copy-multishow-section.test.mjs); production uses the defaults.
 *
 * Markers use `_` for spaces (run-script splits args on spaces). Without
 * --apply it prints the plan. Exit 1 when the copy is refused, so a plan
 * action fails loudly. Then rescore the target show (llm-ensemble-score.yml
 * show_id=<target>, needs_rescore=true).
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const { planSectionCopy, planOwnTrim, sectionByMarkers, isHeldSplitSibling } = require('./lib/multishow-section-copy');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `copy-multishow-section.js — copy one show's section of a multi-review column into its own row
Usage:
  node scripts/copy-multishow-section.js --from=<show>/<file>.json --to-show=<showId> --expect-start=w1_w2_w3_w4 --expect-end=w1_w2_w3_w4 [--apply]
  ... --method=markers [--own-start=w1_w2_w3_w4 --own-end=w1_w2_w3_w4]   (no venue boxes: cut by markers, optionally trim the source to its own section)
  node scripts/copy-multishow-section.js --from=<show>/<file>.json --trim-only --own-start=w1_w2_w3_w4 --own-end=w1_w2_w3_w4 [--apply]
`;

function loadSectionExtractor(showsPath) {
  // The section logic is the scorer's (TypeScript); tsx/cjs lets plain node load it.
  createRequire(__filename)('tsx/cjs');
  const vbs = require('./llm-scoring/venue-box-sections.ts');
  if (!showsPath) return vbs.extractVenueBoxSectionForShowId;
  // --shows=<file> (tests): the same extractor against a fixture shows list.
  const raw = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
  const shows = raw.shows || raw;
  return (text, showId) => {
    const target = shows.find((s) => s.id === showId);
    return target ? vbs.extractVenueBoxSection(text, target, shows) : { ok: false, reason: 'unknown show', boxes: 0 };
  };
}

// The target show's title, for a held source whose automated verdict names it (BRO-6736).
function showTitle(showsPath, showId) {
  try {
    const raw = JSON.parse(fs.readFileSync(showsPath || path.join(__dirname, '..', 'data', 'shows.json'), 'utf8'));
    const s = (raw.shows || raw).find((x) => x.id === showId);
    return s ? s.title : null;
  } catch { return null; }
}

/** BRO-10470: cut the --from row to its own section; no second row is filed. */
function trimOnly({ from, toShow, arg, apply }) {
  if (!from || toShow || from.includes('..') || !arg('own-start') || !arg('own-end')) { console.error(USAGE); return 2; }
  const sourcePath = path.join(arg('dir') || path.join(__dirname, '..', 'data', 'review-texts'), from);
  if (!fs.existsSync(sourcePath)) { console.error(`not found: ${from}`); return 1; }
  const source = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
  // Only while the trimmed text is still there: a re-collection can put the whole article back.
  if (source.multiShowOwnTrim && (source.fullText || '').length === source.multiShowSplitTextLength) { console.log(`ALREADY TRIMMED ${from}`); return 0; }
  const plan = planOwnTrim({ source, sourceShowId: from.split('/')[0], ownSection: sectionByMarkers(source.fullText || '', arg('own-start'), arg('own-end')) });
  if (!plan.ok) { console.error(`REFUSED ${from}: ${plan.reason}`); return 1; }
  console.log(`${apply ? 'TRIMMED' : 'WOULD TRIM'} ${from}: ${plan.reason}`);
  if (!apply) return 0;
  require('./lib/rescore-flagging').markRescoreNeeded(plan.parent, 'text cut to its own section of a multi-show page (BRO-10470)');
  const { safeWriteReview } = require('./lib/review-write-guard');
  const w = safeWriteReview(sourcePath, plan.parent, { merge: false, force: true });
  if (w && w.wrote === false) { console.error(`trim write refused: ${JSON.stringify(w)}`); return 1; }
  return 0;
}

function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  const arg = (k) => { const a = argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.split('=').slice(1).join('=') : null; };
  const from = arg('from');
  const toShow = arg('to-show');
  if (argv.includes('--trim-only')) return trimOnly({ from, toShow, arg, apply: argv.includes('--apply') });
  if (!from || !toShow || from.includes('..') || toShow.includes('/') || toShow.includes('..')) { console.error(USAGE); return 2; }
  const root = arg('dir') || path.join(__dirname, '..', 'data', 'review-texts');
  const sourceShowId = from.split('/')[0];
  const fileName = path.basename(from);
  const sourcePath = path.join(root, from);
  if (!fs.existsSync(sourcePath)) { console.error(`not found: ${from}`); return 1; }
  const showsPath = arg('shows');
  const { loadLiveShowIds, filterToLiveShowIds } = require('./lib/live-show-ids');
  if (filterToLiveShowIds([toShow], showsPath ? loadLiveShowIds(showsPath) : loadLiveShowIds()).dropped.length) { console.error(`REFUSED ${toShow}: not a show id in shows.json (BRO-5789: no orphan review folders)`); return 1; }
  const targetDir = path.join(root, toShow);
  const targetPath = path.join(targetDir, fileName);

  const source = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
  const target = fs.existsSync(targetPath) ? JSON.parse(fs.readFileSync(targetPath, 'utf8')) : null;
  const { loadBlocklist, findBlockedEntry } = require('./lib/poller-blocklist');
  if (source.url && fs.existsSync(targetDir) && findBlockedEntry(loadBlocklist(targetDir), source.url)) {
    console.error(`REFUSED ${toShow}/${fileName}: the column url is on ${toShow}'s blocklist`);
    return 1;
  }
  const methodArg = arg('method');
  if (methodArg && !['markers', 'venue-box'].includes(methodArg)) { console.error(`unknown --method=${methodArg} (markers or venue-box)`); return 2; }
  const method = methodArg === 'markers' ? 'markers' : 'venue-box';
  // A re-run after a successful marker split: the source already holds only its own
  // section, so the shared markers are gone. Nothing left to do.
  if (method === 'markers' && source.multiShowSplitParent && source.multiShowSplitMethod === 'markers'
    && target && target.multiShowSectionCopy && target.multiShowSectionCopy.fromShowId === sourceShowId) {
    console.log(`ALREADY FILED ${from} -> ${toShow}/${fileName}: marker split already applied`);
    return 0;
  }
  // BRO-6736 held trim re-run: the source was already cut to its own section.
  if (method === 'markers' && source.multiShowHeldTrim && source.multiShowHeldTrim.targetShowId === toShow
    && isHeldSplitSibling(target, source, sourceShowId)) {
    console.log(`ALREADY TRIMMED ${from}: ${toShow}/${fileName} holds its section, source already cut to its own`);
    return 0;
  }
  const section = method === 'markers'
    ? sectionByMarkers(source.fullText || '', arg('expect-start'), arg('expect-end'))
    : loadSectionExtractor(showsPath)(source.fullText || '', toShow);
  const ownStart = arg('own-start');
  const ownEnd = arg('own-end');
  if ((ownStart || ownEnd) && (method !== 'markers' || !ownStart || !ownEnd)) { console.error('--own-start and --own-end go together and need --method=markers'); return 2; }
  // Without its own section the source keeps the whole article and keeps scoring both shows.
  if (method === 'markers' && !ownStart) { console.error('--method=markers needs --own-start and --own-end'); return 2; }
  const ownSection = ownStart ? sectionByMarkers(source.fullText || '', ownStart, ownEnd) : null;
  const plan = planSectionCopy({
    source, sourceShowId, section, target, targetShowId: toShow, targetTitle: showTitle(showsPath, toShow),
    expectStart: arg('expect-start'), expectEnd: arg('expect-end'), method, ownSection,
  });
  if (!plan.ok) { console.error(`REFUSED ${toShow}/${fileName}: ${plan.reason}`); return 1; }
  const apply = argv.includes('--apply');
  console.log(`${apply ? 'COPIED' : 'WOULD COPY'} ${from} -> ${toShow}/${fileName}: ${plan.reason}`);
  if (!apply) return 0;

  const { safeWriteReview } = require('./lib/review-write-guard');
  // Held trim (BRO-6736): the target already holds its section; only the source is cut.
  if (!plan.row) {
    const h = safeWriteReview(sourcePath, plan.parent, { merge: false, force: true });
    if (h && h.wrote === false) { console.error(`source trim write refused: ${JSON.stringify(h)}`); return 1; }
    return 0;
  }
  fs.mkdirSync(targetDir, { recursive: true });
  // safeWriteReview mutates the record it is handed (the url-change clear).
  const columnDate = plan.row.publishDate || null;
  const w = safeWriteReview(targetPath, { ...plan.row });
  if (w && w.wrote === false) { console.error(`target write refused: ${JSON.stringify(w)}`); return 1; }
  // A url change clears the old record's publishDate even when the column's
  // date is the same day (url-change-invariant: a carried-over date is stale).
  // The date here is the column's own, so set it again now the url is stable.
  const written = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
  if (columnDate && !written.publishDate) {
    const d = safeWriteReview(targetPath, { ...written, publishDate: columnDate });
    if (d && d.wrote === false) { console.error(`publishDate write refused: ${JSON.stringify(d)}`); return 1; }
  }
  // A source cut down to its own section replaces the stored row: the whole
  // article's llmScore/ensembleData must not survive the trim.
  const p = ownSection ? safeWriteReview(sourcePath, plan.parent, { merge: false, force: true }) : safeWriteReview(sourcePath, plan.parent);
  if (p && p.wrote === false) { console.error(`source sibling marker write refused: ${JSON.stringify(p)}`); return 1; }
  return 0;
}

if (require.main === module) process.exit(main());

module.exports = { main };
