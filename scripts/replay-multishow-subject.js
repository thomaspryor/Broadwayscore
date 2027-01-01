#!/usr/bin/env node
/**
 * replay-multishow-subject.js — read-only (BRO-7053).
 * Replays detectMultiShowContent over every stored review fullText with and
 * without one counting rule and lists the files whose verdict flips.
 *   --rule=subject (default)  the BRO-7053 subject-name exemption
 *   --rule=nested             BRO-10459: a title inside a longer title is not counted
 * namesOwnShow:false marks the flips that matter: assessTextQuality only refuses
 * a multi-show text that never names its own show.
 * Prints ids, outlets, lengths and counts only, never review text.
 * Usage: node scripts/replay-multishow-subject.js [--rule=nested] [--dir=review-texts] [--show=a,b] [--shard=i/n] [--limit=N]
 */
'use strict';
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { detectMultiShowContent, validateShowMentioned } = require('./lib/content-quality');
const { listShowDirs } = require('./lib/list-show-dirs');
const { isReviewTextFile } = require('./lib/review-text-sidecars');
const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const val = (n) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
const only = val('show') ? val('show').split(',') : null;
const [si, sc] = val('shard') ? val('shard').split('/').map(Number) : [0, 1];
if (!(sc >= 1 && si >= 0 && si < sc)) { console.error('--shard must be i/n'); process.exit(2); }
const limit = Number(val('limit') || 100);
const dir = val('dir') || path.join(ROOT, 'data', 'review-texts');
const OLD_RULE = { subject: { subjectNames: false }, nested: { nestedTitles: false } }[val('rule') || 'subject'];
if (!OLD_RULE) { console.error('--rule must be subject or nested'); process.exit(2); }
const { defaultShows } = require('./lib/title-containment');
const titles = new Map(defaultShows().map((s) => [s.id, s.title]));
const shows = listShowDirs(dir, { silent: true }).sort().filter((_, i) => i % sc === si).filter((d) => !only || only.includes(d));
let scanned = 0, flaggedBefore = 0, newlyFlagged = 0; const restored = [];
for (const show of shows) {
  for (const f of fs.readdirSync(path.join(dir, show))) {
    if (!isReviewTextFile(f)) continue;
    let j; try { j = JSON.parse(fs.readFileSync(path.join(dir, show, f), 'utf8')); } catch { continue; }
    const text = j.fullText; if (!text || typeof text !== 'string') continue;
    scanned++;
    const before = detectMultiShowContent(text, show, OLD_RULE);
    const after = detectMultiShowContent(text, show);
    if (!before.detected) { if (after.detected) newlyFlagged++; continue; }
    flaggedBefore++;
    if (!after.detected) restored.push({ show, file: f, outlet: j.outletId || j.outlet || null, len: text.length, before: before.showsFound.length, after: after.showsFound.length, incompleteReason: j.incompleteReason || null, namesOwnShow: validateShowMentioned(text, titles.get(show), show).valid });
  }
}
console.log(JSON.stringify({ shard: `${si}/${sc}`, scanned, flaggedBefore, newlyFlagged, flippedToClean: restored.length, flippedNotNamingShow: restored.filter((r) => !r.namesOwnShow).length, rows: restored.slice(0, limit) }, null, 1));
