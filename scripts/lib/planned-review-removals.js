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

/** plannedRemovals over the plans on disk. A missing folder or an unreadable plan excuses nothing. */
function loadPlannedRemovals(baselineAt, dir = DEFAULT_DIR) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { /* no plans here */ }
  const plans = names.map((f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } });
  return plannedRemovals(plans, baselineAt);
}

module.exports = { plannedRemovals, loadPlannedRemovals, reviewUrlBefore, changesVisibility, REBUILD_LAG_MS };
