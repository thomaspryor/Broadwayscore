'use strict';
/**
 * BRO-9657: pure decisions for scripts/auto-draft-orphan-productions.js.
 *
 * When scripts/cluster-orphan-productions.js --gate fails (3+ wrongProduction reviews of a production that is
 * missing from shows.json), a person used to research the production, write a spec and run
 * scripts/apply-orphan-production.js by hand (BRO-8559, BRO-8894, BRO-9615). The auto-drafter does it:
 *
 *   draft     return engagement: a same-title host show whose venue the cluster's reviews name -> same venue,
 *             category and market, new year, dates estimated from the review dates (priorRunOf the host);
 *             otherwise the Playbill page validate-show-venue.js finds for a skeleton supplies venue and dates.
 *   validate  every draft goes through validate-show-venue.js validateOne. Only a 'match' is added straight away
 *             (provisional: true, so the --all-provisional sweep keeps checking it).
 *   hold      anything else is held and settled by model vote (Claude, OpenAI, Gemini), never a person:
 *               all three models say "new-run" AND the draft is a return engagement -> add (provisional);
 *               every answering model (2+) says "not-production"                   -> status c, key absorbed;
 *               otherwise retry weekly; MAX_VOTE_TRIES counted tries               -> parked-no-source, key absorbed.
 *             A vote never invents a venue: a draft with no real host venue can only be parked, never added.
 */

const { foldDiacritics } = require('./title-match');
const { slugify } = require('./deduplication');
// Draft venues go through the same write sanitizer shows.json writes use (audit-venue-write-guard.js).
const { sanitizeVenueForWrite } = require('./venue-classification');
const { normTitle, parseDate, DAY, COVER_SLACK_DAYS } = require('./orphan-production-clusters');

const MAX_VOTE_TRIES = 3;
const VOTE_RETRY_DAYS = 7;
const FULL_PANEL = 3; // Claude, OpenAI and Gemini
const RECENT_CLOSE_DAYS = 60; // last review within this many days: the run may still be on, leave closingDate open
// Rows with any of these statuses are settled; a cluster with one is never drafted again.
const SETTLED_STATUSES = new Set(['a-planned', 'a-done', 'a-auto-drafted', 'b', 'c', 'conflict', 'parked-no-source']);
const HELD_STATUS = 'held-auto-draft';
const ID_SUFFIX = { regional: 'regional', 'off-broadway': 'off-broadway', 'west-end': 'west-end', 'off-west-end': 'off-west-end', tour: 'tour', broadway: '' };

const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Failing gate clusters that still need a draft: no settled ledger row, and a held row only once its retry date passed.
 * @param {Array<{key:string, proposedId:string}>} proposals from cluster-orphan-productions.js --json
 * @param {string[]} failureKeys title|market keys the gate failed on
 * @param {Array<object>} rows data/audit/orphan-production-parked-clusters.json rows
 */
/** Ledger rows that belong to one cluster: by cluster id (two runs of one title share a key), else the proposed id. */
function rowsFor(p, rows) {
  return rows.filter((r) => (r.clusterId ? r.clusterId === p.id : r.proposedId === p.proposedId));
}

function pendingClusters(proposals, failureKeys, rows, now) {
  const failing = new Set(failureKeys);
  const seen = new Set();
  return proposals.filter((p) => {
    // Per cluster, not per key: a second run of the same title (same title|market key) is its own production.
    if (!failing.has(p.key) || seen.has(p.id)) return false;
    seen.add(p.id);
    const mine = rowsFor(p, rows);
    if (mine.some((r) => SETTLED_STATUSES.has(r.status))) return false;
    const held = mine.find((r) => r.status === HELD_STATUS);
    if (held && held.specPath) return false; // an add already started: unfinishedAdds finishes it, never a second draft
    return !held || !held.nextTryAfter || Date.parse(held.nextTryAfter) <= now;
  });
}

/** Held rows whose add started (specPath saved) but whose add or rehome never finished: retried from the saved spec. */
function unfinishedAdds(rows) {
  return rows.filter((r) => r.status === HELD_STATUS && typeof r.specPath === 'string' && r.specPath);
}

// Words that name no venue on their own: generic house words, places and directions. A needle left with only these
// ("Public Theater" -> "public", "New York Theatre Workshop" -> "new york") would match almost any review.
const VENUE_STOPWORDS = new Set(('the a an of at and on in theatre theater theatres company playhouse stage stages studio studios '
  + 'center centre hall house arts art music opera public second first new york city national royal west east north south '
  + 'street square park road lane place grand little old main upstairs downstairs space room rep repertory festival '
  + 'chicago london boston washington los angeles san francisco').split(' '));
const MIN_NEEDLE_LEN = 6;
const tokens = (s) => foldDiacritics(String(s || '')).toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * The distinctive word(s) of a venue name a review would print, or null: "Lifeline Theatre, Chicago, IL" -> "lifeline".
 * Null when what is left after the stopwords is shorter than MIN_NEEDLE_LEN letters.
 */
function venueNeedle(venue) {
  const words = tokens(String(venue || '').split(',')[0]).split(' ').filter((w) => w && !VENUE_STOPWORDS.has(w));
  const needle = words.join(' ');
  return needle.replace(/ /g, '').length >= MIN_NEEDLE_LEN ? needle : null;
}

/** Whole-word match of a needle in a URL / outlet string (so "lifeline" never matches "lifelines" or "pipeline"). */
function hasNeedle(hay, needle) {
  return !!needle && ` ${tokens(hay)} `.includes(` ${needle} `);
}

/** A free id for a new run: <slug>-<suffix>-<year>, -2, -3... when taken (proposeEntry's convention). */
function freeId(title, category, year, existingIds) {
  const suffix = ID_SUFFIX[category];
  if (suffix === undefined) return null;
  const base = [slugify(title), suffix, String(year)].filter(Boolean).join('-');
  let id = base;
  for (let n = 2; existingIds.has(id); n++) id = `${base}-${n}`;
  return id;
}

function estimatedDates(firstMs, lastMs, now) {
  return {
    previewsStartDate: null,
    openingDate: iso(firstMs),
    // A run whose last review is recent may still be playing; an older one closed no earlier than its last review.
    closingDate: now - lastMs > RECENT_CLOSE_DAYS * DAY ? iso(lastMs) : null,
  };
}

/**
 * Return-engagement draft, or null. The host must be a same-title show at a named venue that at least half of the
 * cluster's reviews name in their outlet or opening text (whole word, never the URL), so the venue is never guessed.
 * @param {{title:string, firstMs:number, lastMs:number}} cluster
 * @param {Array<object>} hosts shows.json rows holding the cluster's reviews
 * @param {Array<{outlet?:string, text?:string}>} evidence the cluster's review files (text = headline + first ~800 chars)
 */
function returnEngagementDraft(cluster, hosts, evidence, existingIds, now) {
  const need = Math.max(2, Math.ceil(evidence.length / 2));
  for (const h of hosts) {
    if (!h || normTitle(h.title) !== normTitle(cluster.title)) continue;
    const needle = venueNeedle(h.venue);
    if (!needle) continue;
    // Counted from the outlet name and the TOP of the review's own text (headline + first ~800 chars, cut by the
    // caller), whole word, never the URL (CLAUDE.md 3: no metadata from URLs). Deeper text mentions venues in passing.
    const hits = evidence.filter((e) => hasNeedle(`${e.outlet || ''} ${e.text || ''}`, needle)).length;
    if (hits < need) continue;
    const year = new Date(cluster.firstMs).getUTCFullYear();
    const id = freeId(h.title, h.category, year, existingIds);
    if (!id) continue;
    return {
      kind: 'return-engagement',
      spec: {
        id, title: h.title, venue: sanitizeVenueForWrite(h.venue), venueNeedles: [needle], type: h.type || 'play', isRevival: !!h.isRevival,
        category: h.category, market: h.market, season: null, priorRunOf: h.id,
        ...estimatedDates(cluster.firstMs, cluster.lastMs, now),
        openingDateSource: 'orphan-review-dates-estimate',
        evidenceUrls: evidence.map((e) => e.url).filter(Boolean).slice(0, 5),
      },
      why: `${hits}/${evidence.length} reviews name the host venue near the top "${h.venue}" (${h.id})`,
    };
  }
  return null;
}

/** category + market from a Playbill <title> market label ("Off-Broadway", "Broadway", "West End", "Off-West End"). */
function playbillMarket(label) {
  const l = String(label || '').toLowerCase().replace(/[^a-z]/g, '');
  if (l === 'offbroadway') return { category: 'off-broadway', market: 'broadway' };
  if (l === 'broadway') return { category: 'broadway', market: 'broadway' };
  if (l === 'offwestend') return { category: 'off-west-end', market: 'west-end' };
  if (l === 'westend') return { category: 'west-end', market: 'west-end' };
  return null;
}

/**
 * Draft from the Playbill page validate-show-venue.js found for a skeleton, or {refuse}. The page's run must cover
 * every review date (same slack as the orphan definition), or it describes another production.
 * @param {object} validation validateOne's result for the skeleton ({playbillUrl, parsed:{titleParse, dates}})
 */
function playbillDraft(cluster, validation, existingIds, now) {
  const p = validation && validation.parsed;
  if (!validation || !validation.playbillUrl || !p) return { refuse: `no Playbill page (${validation ? validation.result : 'no result'})` };
  const t = p.titleParse || {};
  const d = p.dates || {};
  const mk = playbillMarket(t.market);
  if (!mk) return { refuse: `Playbill market "${t.market || '?'}" is not one this drafter adds` };
  // A West End cluster must not pick up a Broadway page (or the reverse); an unknown cluster market is held.
  if (!cluster.market || mk.market !== cluster.market) return { refuse: `Playbill page market ${mk.market} does not match the cluster market ${cluster.market || 'unknown'}` };
  if (!t.venue) return { refuse: 'Playbill page venue unreadable' };
  const start = parseDate(d.firstPreview || d.openingDate);
  if (!start) return { refuse: 'Playbill page has no run dates' };
  const end = parseDate(d.closingDate) || now;
  const slack = COVER_SLACK_DAYS * DAY;
  if (cluster.firstMs < start - slack || cluster.lastMs > end + slack) {
    return { refuse: `Playbill run ${iso(start)}..${iso(end)} does not cover reviews ${iso(cluster.firstMs)}..${iso(cluster.lastMs)}` };
  }
  const id = freeId(cluster.title, mk.category, new Date(parseDate(d.openingDate) || start).getUTCFullYear(), existingIds);
  return {
    kind: 'playbill',
    spec: {
      id, title: cluster.title, venue: sanitizeVenueForWrite(t.venue), venueNeedles: [venueNeedle(t.venue) || t.venue.toLowerCase()],
      type: 'play', isRevival: false, ...mk, season: null,
      previewsStartDate: d.firstPreview || null, openingDate: d.openingDate || d.firstPreview, closingDate: d.closingDate || null,
      openingDateSource: 'playbill', evidenceUrls: [validation.playbillUrl],
    },
    why: `Playbill page ${validation.playbillUrl}`,
  };
}

/**
 * May a model vote add this held draft? Only a return engagement (venue from a real host show), and only when
 * validate-show-venue found NO page to compare with. A page that exists and contradicts the draft (mismatch, e.g. the
 * Midnight announcements vs Playbill's October opening) is evidence against it, so the vote can then only park.
 */
const NO_PAGE_RESULTS = new Set(['no-playbill-url', 'exempt-no-playbill', 'no-london-url']);
function voteCanAdd(draft, validation) {
  return !!draft && draft.kind === 'return-engagement' && !!validation && NO_PAGE_RESULTS.has(validation.result);
}

/** What a validate-show-venue.js validateOne result means for a draft: only a clean match is added straight away. */
function validationDecision(result) {
  return result && result.result === 'match' ? 'add' : 'hold';
}

const VOTES = new Set(['new-run', 'not-production', 'unsure']);
function parseVote(text) {
  const m = String(text || '').match(/\{[^{}]*\}/);
  if (!m) return null;
  try { const v = JSON.parse(m[0]).verdict; return VOTES.has(v) ? v : null; } catch { return null; }
}

/** The question for each model: titles, venues, outlets, dates and URLs only, never review text. */
function buildVotePrompt(cluster, draft, evidence, host) {
  const lines = evidence.slice(0, 10).map((e) => `- ${e.date || '?'} ${e.outlet || '?'}: ${e.url || '(no url)'}`);
  return [
    'A theatre review site files each review under one production. These reviews were set aside because their dates fall outside every listed production of this title.',
    `Title: "${cluster.title}". Review dates ${iso(cluster.firstMs)} to ${iso(cluster.lastMs)}.`,
    host ? `Listed production they were found on: ${host.title} at ${host.venue || 'unknown venue'} (${host.openingDate || '?'} to ${host.closingDate || '?'}).` : '',
    draft ? `Proposed new listing: ${draft.spec.title} at ${draft.spec.venue}, opening about ${draft.spec.openingDate}.` : 'No venue could be confirmed for a new listing.',
    'Reviews:', ...lines,
    '',
    'Answer "new-run" only if these are reviews of a real stage run of this title at the proposed venue in that period that the listed production does not cover; "not-production" if they are not reviews of a stage run (a film, broadcast, recording, announcement or preview article) or are reviews of the listed production itself; else "unsure".',
    'Reply with JSON only: {"verdict":"new-run"|"not-production"|"unsure","why":"<one short sentence>"}',
  ].filter((l) => l !== '').join('\n');
}

/**
 * Settle a held draft from one round of votes.
 * @param {{tries?:number}} row the held ledger row (or {})
 * @param {Array<{verdict:string|null}>} votes castVote() output
 * @param {{canAdd:boolean, now:number}} opts canAdd: the draft is a return engagement (venue from a real host)
 * @returns {{outcome:'add'|'c'|'parked-no-source'|'held', tries:number, nextTryAfter?:string}}
 */
function settleHeld(row, votes, { canAdd, now }) {
  const answered = votes.map((v) => v.verdict).filter(Boolean);
  const tries = (row.tries || 0) + (answered.length >= 2 ? 1 : 0);
  // Adding is the riskier direction (a wrong listing goes live, provisional or not): a full panel of FULL_PANEL models
  // must answer and agree. Two "new-run" answers were wrong on a real past cluster (The Bridge, an Edinburgh run).
  if (answered.length >= FULL_PANEL && answered.every((v) => v === 'new-run') && canAdd) return { outcome: 'add', tries };
  if (answered.length >= 2 && answered.every((v) => v === 'not-production')) return { outcome: 'c', tries };
  if (tries >= MAX_VOTE_TRIES) return { outcome: 'parked-no-source', tries };
  return { outcome: 'held', tries, nextTryAfter: new Date(now + VOTE_RETRY_DAYS * DAY).toISOString() };
}

/**
 * Baseline after a cluster is settled without a show entry (status c or parked-no-source): absorb its key at its
 * current total, the same thing --update-baseline did when a person parked a cluster. Other keys are untouched.
 */
function absorbBaselineKey(baselineClusters, key, count) {
  return { ...baselineClusters, [key]: Math.max(count, baselineClusters[key] || 0) };
}

/**
 * The ledger row written BEFORE an add touches shows.json. It carries the spec path, so pendingClusters never drafts
 * the cluster again (no second -2 entry after a crash) and unfinishedAdds finishes the add/rehome on the next run.
 */
function addStartedRow(proposal, specId, specPath, now) {
  return {
    proposedId: specId, clusterId: proposal.id, clusterKey: proposal.key, market: proposal.market, reviews: proposal.reviewCount,
    hosts: Object.keys(proposal.hosts || {}), status: HELD_STATUS, specPath,
    reason: 'BRO-9657 auto-draft: add started', decidedAt: new Date(now).toISOString(),
  };
}

/** Replace this cluster's held row (or append). Mutates and returns rows. */
function upsertHeldRow(rows, row) {
  const i = rows.findIndex((r) => r.status === HELD_STATUS && (row.clusterId ? r.clusterId === row.clusterId : r.clusterKey === row.clusterKey));
  if (i >= 0) rows[i] = row; else rows.push(row);
  return rows;
}

/**
 * apply-orphan-production.js --rehome outcome, read from its REHOME_RESULT line. ok only on exit 0 AND at least one
 * review moved (or already on the new show from an earlier try, alreadyHomed > 0): a 0-move rehome left the reviews
 * hidden, so the add stays unfinished (held with its spec path) instead of settling.
 */
function rehomeOutcome(status, stdout, { alreadyHomed = 0 } = {}) {
  const line = String(stdout || '').split('\n').reverse().find((l) => l.startsWith('REHOME_RESULT '));
  let r = null;
  try { r = line ? JSON.parse(line.slice('REHOME_RESULT '.length)) : null; } catch { r = null; }
  if (status !== 0) return { ok: false, added: true, moved: r ? r.moved : null, note: `rehome failed (exit ${status}); retried next run` };
  if (!r) return { ok: false, added: true, moved: null, note: 'rehome printed no REHOME_RESULT; retried next run' };
  if (r.moved === 0 && !(alreadyHomed > 0)) return { ok: false, added: true, moved: 0, note: `rehome moved 0 reviews (rejected=${r.rejected}, dupes=${r.dupeLeft}, held=${r.heldLeft}); retried next run` };
  return { ok: true, added: true, moved: r.moved, note: `rehome moved=${r.moved}${alreadyHomed ? ` (already on the show: ${alreadyHomed})` : ''}` };
}

/**
 * Baseline total to absorb for a key once every gated cluster under it is settled, or null while any is still open
 * (absorbing early would silence a second run of the same title before it is drafted). Clusters that became a show
 * entry (a-auto-drafted / a-done) are left out: their reviews are covered now and leave the gate's key total.
 */
function baselineTotalForKey(proposals, key, rows) {
  let total = 0;
  for (const p of proposals.filter((x) => x.key === key)) {
    const settled = rowsFor(p, rows).find((r) => SETTLED_STATUSES.has(r.status));
    if (!settled) return null;
    if (settled.status !== 'a-auto-drafted' && settled.status !== 'a-done') total += p.reviewCount;
  }
  return total;
}

/**
 * After an undone add, remove the push-refusal sentinel validate-data wrote for it, so later push-core-data steps in
 * the job still run. Never removes a sentinel that existed before this check (another step's verdict). Returns true
 * when it removed one.
 */
function clearOwnSentinel(sentinelPath, existedBefore, fsImpl = require('fs')) {
  if (existedBefore || !fsImpl.existsSync(sentinelPath)) return false;
  fsImpl.unlinkSync(sentinelPath);
  return true;
}

/**
 * BRO-9723: classify one validate-data.js run. errs = its "❌ ERROR:" lines (shared parser with the other set-diff
 * gates, validation-setdiff.js). crashed = it exited non-zero without printing its "❌ FAILED:" summary (uncaught
 * exception, OOM, kill): a crash is never evidence of "no new errors", even when pre-existing error lines were printed.
 */
function validateRun(status, output) {
  const text = String(output || '');
  const errs = [...new Set(require('./validation-setdiff').parseErrorLines(text))];
  const crashed = status !== 0 && !/❌ FAILED:/.test(text);
  return { status, errs, crashed };
}

/** Identity of an error line for before/after comparison: digit runs dropped, because messages embed live counts (shows.length, orphan counts). */
const errorKey = (line) => String(line).replace(/\d+/g, '#');

/**
 * Errors in `after` that were not already in `before` (the draft's own, as opposed to pre-existing ones), plus any
 * error that names `ownId` (the draft's show id: on a retry of an interrupted add the draft is already in the
 * snapshot, so its own errors would otherwise look pre-existing).
 */
function newErrors(before, after, ownId) {
  const known = new Set((before || []).map(errorKey));
  return (after || []).filter((e) => !known.has(errorKey(e)) || (ownId && String(e).includes(ownId)));
}

/** Decision after an add: undo (with the offending errors) or keep. A crashed validate-data run always undoes. */
function draftVerdict(run, knownErrs, ownId) {
  if (run.crashed) return { undo: true, errors: [`validate-data crashed (exit ${run.status}) without its summary; cannot tell what the add changed`] };
  const errors = newErrors(knownErrs, run.errs, ownId);
  return { undo: errors.length > 0, errors };
}

/**
 * Workflow fallback (BRO-9657): shows.json was pushed but the rehomed reviews were not. Rows this run settled as
 * a-auto-drafted (not settled that way in rowsBefore, the committed ledger) go back to held with the spec path, so the
 * next run's retry pass re-runs --add (a no-op, the entry exists) and --rehome and finishes the move. Returns the
 * demoted proposed ids; mutates rows.
 * @param {(id:string) => string} specPathOf repo-relative spec path for a draft id
 */
function demoteUnpushedAdds(rows, rowsBefore, specPathOf) {
  const key = (r) => r.clusterId || r.proposedId;
  const settledBefore = new Set(rowsBefore.filter((r) => r.status === 'a-auto-drafted').map(key));
  const out = [];
  for (const r of rows) {
    if (r.status !== 'a-auto-drafted' || settledBefore.has(key(r))) continue;
    r.status = HELD_STATUS;
    r.specPath = specPathOf(r.proposedId);
    r.reason = `${r.reason || ''}; review-texts push failed, rehome retried next run`.replace(/^; /, '');
    out.push(r.proposedId);
  }
  return out;
}

module.exports = {
  pendingClusters, unfinishedAdds, rowsFor, baselineTotalForKey, venueNeedle, hasNeedle, freeId, returnEngagementDraft, playbillMarket, playbillDraft, validationDecision, voteCanAdd,
  parseVote, buildVotePrompt, settleHeld, absorbBaselineKey, addStartedRow, upsertHeldRow, rehomeOutcome, clearOwnSentinel, validateRun, newErrors, draftVerdict, errorKey, demoteUnpushedAdds,
  SETTLED_STATUSES, HELD_STATUS, MAX_VOTE_TRIES, VOTE_RETRY_DAYS, FULL_PANEL,
};
