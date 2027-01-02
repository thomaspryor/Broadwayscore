'use strict';
/**
 * Pure helpers for scripts/audit-live-show-art.js (BRO-5744).
 * Kept separate so the selection and classification rules are unit-tested
 * against the real functions (CLAUDE.md section 15).
 */

const { isVerifierError } = require('./verify-image');
const REVIEWED_ART = require('./live-art-reviewed.json');

const LIVE_STATUSES = ['open', 'previews', 'upcoming', 'announced'];
const LIVE_ART_ALERT_KEY = 'live-show-art:wrong-work';

// verifyImage issue categories that mean the art shows another work or no work.
const WRONG_WORK_ISSUES = {
  wrong_show: 'wrong_show',
  non_theatre_work: 'non_theatre_work',
  generic_image: 'generic_image',
  placeholder: 'generic_image',
  social_media_logo: 'generic_image',
  seating_chart: 'generic_image',
  ticket_listing: 'generic_image',
};

// Served art the sweep looks at. The sweep used to check only the thumbnail, so a
// wrong POSTER shipped unseen: Rope (St. Clement's) served The Lost Boys' poster
// while its thumbnail was something else (BRO-6995). Heroes are wide banners the
// verifier prompt is not written for, so a hero row is kept only at HIGH
// confidence (Michael (Kiln) served a wrong hero, BRO-6997).
const AUDITED_FORMATS = ['thumbnail', 'poster', 'hero'];

// Show types whose art is routinely a venue card, a comedian or an event graphic, which the
// verifier reads as generic_image / non_theatre_work. Those two kinds are dropped for them;
// wrong_show still flags (BRO-6997: 15 generic + 5 non-theatre flags were mostly one-off events).
const EVENT_TYPES = ['special'];
const EVENT_NOISE_KINDS = ['generic_image', 'non_theatre_work'];

// The verifier raises wrong_production when the art is for the RIGHT work but names another production
// (a transfer's "Direct from the West End", "The Young Vic production of", a different director). That is
// the same work, not "art of another work", so the sweep does not flag it; 2026-11-12 re-run: 78 flagged,
// sampled ones were Montauk, AMAZE, A View from the Bridge and Jason Manford showing their own title (BRO-6836).
// Free-text description matching is deliberately NOT used: "not the correct title" and a same-title
// different-author rejection (verify-image BRO-5022) both say "correct title" yet are real wrong art.

// Kinds that mean "art of ANOTHER work" and so raise the alert. generic_image (a title card, a candle, a prop
// photo) stays in the report and the run summary only: of the 13 generic rows on the 2026-12-28 run none was
// flagged for another work, yet new ones arrived every week and kept the alert open for two months (BRO-6836).
// other_production only comes from the closed-show check (closed-show-art.js, BRO-10530): a 1975 run showing its
// 2018 revival's poster. The live check above still ignores that difference on purpose.
const ALERT_KINDS = ['wrong_show', 'non_theatre_work', 'other_production'];

/** True when a human already confirmed this exact file (by md5) shows the right work (BRO-6836). */
function isReviewedArt(showId, md5, reviewed = REVIEWED_ART) {
  return Boolean(showId && md5 && reviewed && reviewed[showId] && Object.prototype.hasOwnProperty.call(reviewed[showId], md5));
}

const hasPath = (v) => typeof v === 'string' && v.length > 0;

/** Show ids on the critics' year-end list pages. Closed shows stay on those pages for good. */
function collectionShowIds(collectionsData) {
  const ids = new Set();
  for (const c of Object.values((collectionsData && collectionsData.collections) || {})) {
    for (const l of (c && c.lists) || []) for (const e of (l && l.entries) || []) if (e && e.showId) ids.add(e.showId);
  }
  return ids;
}

/**
 * Shows that carry a thumbnail, poster or hero path, in shows.json order: every live one, plus
 * any in `alsoIds` whatever its status. Mass (Donmar, closed June 2026) served a Chicago poster
 * from "Northampton, Mass" on a list page, unseen, because only live shows were checked (BRO-10525).
 */
function selectLiveShows(shows, { statuses = LIVE_STATUSES, showId = null, alsoIds = new Set() } = {}) {
  return (Array.isArray(shows) ? shows : []).filter(s =>
    s && (statuses.includes(s.status) || alsoIds.has(s.id))
    && s.images && AUDITED_FORMATS.some(f => hasPath(s.images[f]))
    && (!showId || s.id === showId));
}

/**
 * What the weekly sweep checks: live shows, every show on a critics' list page (BRO-10525), this week's share
 * of the other closed shows, and any show the open alert still names (BRO-10530), which a later week's share
 * would otherwise skip and wrongly count as fixed.
 */
function showsToAudit(shows, collectionsData, { showId = null, closedIds = new Set(), openMembers = [] } = {}) {
  return selectLiveShows(shows, { showId, alsoIds: new Set([...collectionShowIds(collectionsData), ...closedIds, ...openMembers]) });
}

/**
 * The files to vision-check for a show: each audited format with a path, once
 * per distinct path (a poster that points at the thumbnail's file is one check).
 * @returns {Array<{format: string, path: string}>}
 */
function artFilesToAudit(show) {
  const seen = new Set();
  const out = [];
  for (const format of AUDITED_FORMATS) {
    const p = show && show.images && show.images[format];
    if (!hasPath(p) || seen.has(p)) continue;
    seen.add(p);
    out.push({ format, path: p });
  }
  return out;
}

/**
 * One row per show: a show whose thumbnail and poster are both flagged is one
 * flagged show (the rollup alert keys on the show id). The first row showing
 * another work wins, else the first flagged row, and lists every flagged format; a show with a flagged row drops its
 * verifier-error rows, since the verdict is already known.
 */
function collapseRowsByShow(rows) {
  const byId = new Map();
  for (const r of rows || []) {
    const cur = byId.get(r.id);
    if (!cur) { byId.set(r.id, { ...r, formats: r.format ? [r.format] : [] }); continue; }
    if (cur.errored && !r.errored) { byId.set(r.id, { ...r, formats: r.format ? [r.format] : [] }); continue; }
    if (cur.errored || r.errored) continue;
    const formats = r.format && !cur.formats.includes(r.format) ? [...cur.formats, r.format] : cur.formats;
    // A generic thumbnail must not hide a poster of another show: that row raises the alert (BRO-6836).
    const lead = ALERT_KINDS.includes(r.kind) && !ALERT_KINDS.includes(cur.kind) ? r : cur;
    byId.set(r.id, { ...lead, formats });
  }
  return [...byId.values()];
}

/**
 * Map a verifyImage result to an audit row kind, or null when the art is fine.
 * Verifier errors use the verifier's own predicate (isVerifierError). A
 * production_still / headshot_cast rejection is only dropped when it names no
 * wrong-work issue: a press still of ANOTHER show still carries wrong_show.
 * Low-confidence rejections are dropped; medium and high are kept.
 * @returns {{kind: string, errored: boolean}|null}
 */
function classifyResult(result, { format = null, showType = null } = {}) {
  const r = result || {};
  // Only a real verifier failure is an error. The sweep calls verifyImage without the STRICT
  // prompt block, so its answers never carry workConfirmed and always have strictFieldsMissing
  // set. The old strict-mode check turned every PASSING (match:true) answer into an "error"
  // row (679 of 797 on the 2026-11-05 run), burying the real failures in noise (BRO-6995).
  if (isVerifierError(r)) return { kind: 'error', errored: true };
  if (r.match !== false || r.confidence === 'low') return null;
  if (format === 'hero' && r.confidence !== 'high') return null;
  const issues = Array.isArray(r.issues) ? r.issues : [];
  const eventShow = EVENT_TYPES.includes(showType);
  const kinds = issues.map(i => WRONG_WORK_ISSUES[i]).filter(k => k && !(eventShow && EVENT_NOISE_KINDS.includes(k)));
  const kind = kinds.find(k => ALERT_KINDS.includes(k)) || kinds[0];
  return kind ? { kind, errored: false } : null;
}

/**
 * Verdict after a second look at a file the first look flagged (BRO-6836: single looks flip between runs,
 * 12 flags in one run against 15 in another on the same art). First and second are classifyResult() values.
 * A clean second look drops the flag; a second look that ERRORED does not (an outage must not hide wrong art).
 * When the looks name different kinds, both still reject the file, so one naming another work is enough: a
 * collage of four shows read wrong_show, then generic_image (Who The F*** Are You?, 2026-12-29).
 */
function confirmVerdict(first, second) {
  if (!first || first.errored) return first || null;
  if (!second) return null;
  if (second.errored || second.kind === first.kind) return first;
  return ALERT_KINDS.includes(first.kind) ? first : second;
}

/** Flagged rows that raise the alert. */
function alertableRows(flagged) {
  return (flagged || []).filter(r => ALERT_KINDS.includes(r.kind));
}

/**
 * True when a full sweep proves the condition is over: no row shows another work, at most 2% of shows had a
 * check that errored, and no show the open alert names (openMembers) is among those.
 */
function sweepProvesClean(report, { openMembers = [], unconfirmedIds = [] } = {}) {
  const { totalChecked = 0, flagged = [], uncheckedIds = [] } = report || {};
  const unchecked = new Set(uncheckedIds);
  // A named show one look still rejects is not proven fixed (looks flip between runs).
  if (openMembers.some(id => new Set(unconfirmedIds).has(id))) return false;
  return totalChecked > 0 && alertableRows(flagged).length === 0
    && unchecked.size <= totalChecked * 0.02 && !openMembers.some(id => unchecked.has(id));
}

/** Report written to tmp/live-art-audit.json. */
function buildReport(rows, { generatedAt, totalChecked, statuses = LIVE_STATUSES, uncheckedIds } = {}) {
  const flagged = rows.filter(r => !r.errored);
  const errors = rows.filter(r => r.errored);
  const byKind = {};
  for (const r of flagged) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
  return {
    generatedAt: generatedAt || new Date().toISOString(),
    advisory: true,
    statuses,
    totalChecked,
    flaggedCount: flagged.length,
    alertCount: alertableRows(flagged).length,
    errorCount: errors.length,
    // Every show with a file the verifier could not check, including one whose other file was flagged.
    uncheckedIds: uncheckedIds || errors.map(e => e.id),
    byKind,
    flagged,
    errors: errors.map(e => ({ id: e.id, title: e.title, description: e.description })),
  };
}

/** One rollup alert for the run's rows that show another work (alertableRows), or null when none. */
function buildLiveArtAlert(flagged) {
  const { buildRollupAlert } = require('./rollup-alert');
  return buildRollupAlert({
    key: LIVE_ART_ALERT_KEY,
    items: alertableRows(flagged),
    itemId: (r) => r.id,
    itemBlock: (r) => `- ${r.title || r.id} (${r.id}) [${r.kind}]${r.formats && r.formats.length ? ` (${r.formats.join(', ')})` : ''}: ${String(r.description || '').slice(0, 140)}`,
    title: (xs) => `${xs.length} show(s) carry art of another show or staging`,
    intro: (xs) => `The weekly vision sweep of served thumbnail, poster and hero art flagged ${xs.length} show(s), each on two looks (other_production: a closed show with a different staging's picture). View each image. Wrong: put the production page's own art in place with scripts/apply-verified-key-art.js (or null the field with an approved-fix plan AND git rm the file, or the orphan auto-fix re-attaches it) and add the old file's md5 to data/rejected-images.json. Right: add its md5 to scripts/lib/live-art-reviewed.json.`,
    hint: () => 'node scripts/audit-live-show-art.js --show=<id> --no-write --no-alert   # re-check one show',
    severity: 'warn',
    cooldownHours: 144,
  });
}

module.exports = { ALERT_KINDS, confirmVerdict, alertableRows, sweepProvesClean, isReviewedArt, EVENT_TYPES, LIVE_STATUSES, LIVE_ART_ALERT_KEY, AUDITED_FORMATS, selectLiveShows, collectionShowIds, showsToAudit, artFilesToAudit, collapseRowsByShow, classifyResult, buildReport, buildLiveArtAlert };
