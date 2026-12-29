'use strict';
/**
 * planned-review-removals.js: which reviews left a show page on purpose? (BRO-9829)
 *
 * "Sync: baseline drift" tells the owner a show lost its reviews. On 2026-12-28 both shows it named had been
 * cleaned up by approved fix plans the day before: Dick Whittington (13 to 5) had reviews of the adults-only
 * version moved to that version's page and two out-of-town pantos hidden, and A Christmas Carol at the Bridge
 * (3 to 0) had three reviews of other theatres hidden.
 *
 * execute-approved-fix.js records the address of each review it hides, deletes or moves on the plan's result, so
 * the alarm follows the review itself. A count per show was tried and dropped in review: plans also delete copies
 * that were never on the site, and each of those would have excused a different, really lost review.
 *
 * Not every clean-up runs as a plan (BRO-9844): a session's own sweep and the scorers' vote write straight to the
 * review file (Fosse 1999, 4 to 0 on 2026-10-16). Those are read off the file: decidedOnFiles.
 */
const fs = require('fs');
const path = require('path');
const { reviewKey, reviewAddress } = require('./review-key');

const DEFAULT_DIR = path.join(__dirname, '..', '..', 'data', 'pending-fixes');
// A plan edits the review files; the site drops the row at the next rebuild, normally within the hour. So a plan
// that ran a little before the baseline can still take effect after it.
const REBUILD_LAG_MS = 6 * 60 * 60 * 1000;
// Setting one of these on a review file takes it off the site (rebuild-all-reviews.js, review-guards.js).
const HIDING_FIELDS = Object.freeze(new Set([
  'wrongProduction', 'wrongShow', 'wrongAttribution', 'wrongUrl', 'isRoundupArticle', 'isNonReview', 'isNotReview',
  'isSyndicatedDuplicate', 'duplicateOf', 'duplicateTextOf', 'rejectionReason', 'fabricatedEntry',
]));

const showOf = (file) => { const s = String(file || ''); const i = s.indexOf('/'); return i > 0 ? s.slice(0, i) : null; };
const isMove = (a) => a.operation === 'move' || a.operation === 'rename';

const takesOff = (a) => a.type === 'review-file-op' || (!!a.newValue && a.newValue !== 'false');

/** PURE. Can this plan action take a review off a page, or put a hidden one back? */
function changesVisibility(a) {
  if (!a) return false;
  if (a.type === 'review-file-op') return a.operation === 'delete' || isMove(a);
  return a.type === 'review-field-edit' && HIDING_FIELDS.has(a.field);
}

const isHidden = (rec) => [...HIDING_FIELDS].some((f) => rec[f] && rec[f] !== 'false');

/**
 * The address of the review an action is about to touch, read before it runs: a deleted file has none after.
 * Follows a file the collector renamed since the plan was written.
 * Undefined when the action takes no review off the page: it is another kind of edit, the file was hidden already,
 * or it is a second copy and the page still shows the first one (the address would excuse losing that one).
 */
function reviewUrlBefore(reviewTextsDir, action) {
  try {
    if (!changesVisibility(action)) return undefined;
    const rel = action.type === 'review-file-op' ? action.sourcePath : action.file;
    const root = path.resolve(reviewTextsDir);
    let abs = path.resolve(root, rel);
    if (!abs.startsWith(root + path.sep)) return undefined;
    if (!fs.existsSync(abs)) abs = require('./review-field-edit').resolveRenamedReviewPath(reviewTextsDir, rel);
    const rec = JSON.parse(fs.readFileSync(abs, 'utf8'));
    // A review with no web address is named by its show, outlet and critic (BRO-9829: five 2016 notices hidden on the 1976
    // Robber Bridegroom page had none, so nothing could excuse them and the alarm said the page lost its reviews).
    const show = path.basename(path.dirname(abs));
    const address = reviewAddress(rec, show);
    if (action.type === 'review-field-edit' && !takesOff(action)) return address || undefined; // puts one back
    if (!address || isHidden(rec)) return undefined;
    const twin = fs.readdirSync(path.dirname(abs)).some((name) => {
      const other = path.join(path.dirname(abs), name);
      if (other === abs || !name.endsWith('.json')) return false;
      try { const o = JSON.parse(fs.readFileSync(other, 'utf8')); const same = reviewAddress(o, show); return !!same && reviewKey(same) === reviewKey(address) && !isHidden(o); } catch { return false; }
    });
    return twin ? undefined : address;
  } catch { return undefined; } // the action itself reports a missing or broken file
}

/**
 * PURE.
 * @param {Array<object>} plans parsed data/pending-fixes/*.json
 * @param {string|number|Date} baselineAt when the baseline was written; unreadable = nothing is planned
 * @returns {{hidden: Map<string,Set<string>>, moved: Map<string,Set<string>>}} "show|review key" of each review a
 *   plan hid or deleted there, to the flags that hide it; and the same key to the shows a plan moved it to
 *   ("show|its key there" when the key is another one there)
 */
function plannedRemovals(plans, baselineAt) {
  const hidden = new Map();
  const moved = new Map();
  const from = new Date(baselineAt || NaN).getTime() - REBUILD_LAG_MS;
  const recent = (Number.isFinite(from) ? plans : [])
    .filter((p) => p && (p.status === 'applied' || p.status === 'partial') && Date.parse(p.executedAt || '') >= from)
    .sort((a, b) => Date.parse(a.executedAt) - Date.parse(b.executedAt)); // a later plan can undo an earlier one
  for (const p of recent) {
    const actions = p.plan && Array.isArray(p.plan.actions) ? p.plan.actions : [];
    const results = Array.isArray(p.results) ? p.results : [];
    actions.forEach((a, i) => {
      const r = results[i]; // one result per action, in order (see retired-by-applied-plan.js)
      if (!r || r.ok !== true || !r.reviewUrl || !changesVisibility(a) || r.action !== a.type) return;
      const show = showOf(a.type === 'review-file-op' ? a.sourcePath : a.file);
      if (!show) return;
      const id = `${show}|${reviewKey(r.reviewUrl)}`;
      if (a.type === 'review-file-op' && isMove(a)) {
        const to = showOf(a.destPath);
        // An address made of the show's name changes with the page: name the key it has there.
        const there = String(r.reviewUrl).replace(/^no-address:[^|]*\|/, `no-address:${String(to).toLowerCase()}|`);
        const entry = there === r.reviewUrl ? to : `${to}|${reviewKey(there)}`;
        if (to && to !== show) moved.set(id, (moved.get(id) || new Set()).add(entry));
        return;
      }
      const flags = hidden.get(id) || new Set();
      const flag = a.type === 'review-file-op' ? 'deleted' : a.field;
      if (takesOff(a)) flags.add(flag);
      else flags.delete(flag); // another flag may still hide it
      if (flags.size) hidden.set(id, flags);
      else hidden.delete(id);
    });
  }
  return { hidden, moved };
}

/**
 * PURE. Does this hidden review file say someone decided it does not belong on the page? Two or more scoring models
 * voted it off since the baseline, or the flag's reason opens with the card that decided it ("BRO-5420: review of a
 * London production"). Only the reason counts: a guard's note can open with its own card ("BRO-9342: belongs to ...").
 * An automatic rule (date guard, cross-market guard, one model's opinion) is not a decision: a
 * broken rule that empties a page is what the alarm is for. A flag with no reason is not one either.
 */
function isDecidedRemoval(rec, since) {
  if (!rec || !isHidden(rec)) return false;
  if (rec.rejectionReason && rec.rejectedBy === 'ensemble-scoreability-check' && Number(rec.rejectionAgreeCount) >= 2
    && Date.parse(rec.rejectedAt || '') >= since) return true;
  return [...HIDING_FIELDS].some((f) => rec[f] && rec[f] !== 'false' && !rec[`${f}ManualClear`]
    && /^BRO-\d+\b/.test(String(rec[`${f}Reason`] || '')));
}

/**
 * Looks one review up in its show's folder, reading each folder once and only when asked. The rebuild's own rule says
 * whether a flagged copy is off the site: a manual clear can keep one on with its flag set. A copy flagged only as a
 * duplicate counts as on the site, because the rebuild brings one back when the review it repeats is off.
 * @param {Array<{id?:string}>} shows a folder whose show is not listed excuses nothing
 * @returns {(show:string, key:string) => boolean} true when every copy filed there is off the site, one by a decision
 */
function decidedOnFiles(reviewTextsDir, baselineAt, shows) {
  const { isIncludableForRebuild } = require('./review-guards'); // large: loaded only by callers that read files
  const records = new Map(shows.map((s) => [s && s.id, s]));
  const since = new Date(baselineAt || NaN).getTime() - REBUILD_LAG_MS;
  const byShow = new Map();
  const read = (show) => {
    const keys = new Map();
    if (!records.has(show)) return keys;
    let names = [];
    try { names = fs.readdirSync(path.join(reviewTextsDir, show)).filter((n) => n.endsWith('.json')); } catch { /* no folder: nothing excused */ }
    for (const n of names) {
      let rec;
      try { rec = JSON.parse(fs.readFileSync(path.join(reviewTextsDir, show, n), 'utf8')); } catch { continue; }
      const address = reviewAddress(rec, show);
      if (!address) continue;
      const k = reviewKey(address);
      const seen = keys.get(k) || { off: true, decided: false };
      const off = [...HIDING_FIELDS].some((f) => !f.startsWith('duplicate') && rec[f] && rec[f] !== 'false') && !isIncludableForRebuild(rec, records.get(show), path.join(reviewTextsDir, show, n));
      keys.set(k, { off: seen.off && off, decided: seen.decided || (off && isDecidedRemoval(rec, since)) });
    }
    return keys;
  };
  return (show, key) => {
    if (!byShow.has(show)) byShow.set(show, read(show));
    const r = byShow.get(show).get(key);
    return !!r && r.off && r.decided;
  };
}

/**
 * plannedRemovals over the plans on disk. A missing folder or an unreadable plan excuses nothing.
 * With files it also carries onFile, the decisions written on the review files themselves.
 * @param {{reviewTextsDir:string, shows:Array<{id?:string}>}} [files]
 */
function loadPlannedRemovals(baselineAt, dir = DEFAULT_DIR, files = null) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { /* no plans here */ }
  const plans = names.map((f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } });
  const planned = plannedRemovals(plans, baselineAt);
  return files ? { ...planned, onFile: decidedOnFiles(files.reviewTextsDir, baselineAt, files.shows) } : planned;
}

module.exports = { plannedRemovals, loadPlannedRemovals, decidedOnFiles, isDecidedRemoval, DEFAULT_DIR, reviewUrlBefore, changesVisibility, REBUILD_LAG_MS };
