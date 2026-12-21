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

const { slugify } = require('./deduplication');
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
function pendingClusters(proposals, failureKeys, rows, now) {
  const failing = new Set(failureKeys);
  const seen = new Set();
  return proposals.filter((p) => {
    if (!failing.has(p.key) || seen.has(p.key)) return false;
    seen.add(p.key);
    const mine = rows.filter((r) => r.clusterKey === p.key || r.proposedId === p.proposedId);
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
const tokens = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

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
 * cluster's reviews name in their URL or outlet (whole word), so the venue is never guessed.
 * @param {{title:string, firstMs:number, lastMs:number}} cluster
 * @param {Array<object>} hosts shows.json rows holding the cluster's reviews
 * @param {Array<{url?:string, text?:string}>} evidence the cluster's review files
 */
function returnEngagementDraft(cluster, hosts, evidence, existingIds, now) {
  const need = Math.max(2, Math.ceil(evidence.length / 2));
  for (const h of hosts) {
    if (!h || normTitle(h.title) !== normTitle(cluster.title)) continue;
    const needle = venueNeedle(h.venue);
    if (!needle) continue;
    // Counted only where the URL or outlet names the venue: body text alone mentions venues in passing (past runs,
    // the critic's other shows), (the Merrily We Roll Along film-release reviews counted 4/7 for the Hudson Theatre when text counted).
    const hits = evidence.filter((e) => hasNeedle(`${e.url || ''} ${e.outlet || ''}`, needle)).length;
    if (hits < need) continue;
    const year = new Date(cluster.firstMs).getUTCFullYear();
    const id = freeId(h.title, h.category, year, existingIds);
    if (!id) continue;
    return {
      kind: 'return-engagement',
      spec: {
        id, title: h.title, venue: h.venue, venueNeedles: [needle], type: h.type || 'play', isRevival: !!h.isRevival,
        category: h.category, market: h.market, season: null, priorRunOf: h.id,
        ...estimatedDates(cluster.firstMs, cluster.lastMs, now),
        openingDateSource: 'orphan-review-dates-estimate',
        evidenceUrls: evidence.map((e) => e.url).filter(Boolean).slice(0, 5),
      },
      why: `${hits}/${evidence.length} review URLs/outlets name the host venue "${h.venue}" (${h.id})`,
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
      id, title: cluster.title, venue: t.venue, venueNeedles: [venueNeedle(t.venue) || t.venue.toLowerCase()],
      type: 'play', isRevival: false, ...mk, season: null,
      previewsStartDate: d.firstPreview || null, openingDate: d.openingDate || d.firstPreview, closingDate: d.closingDate || null,
      openingDateSource: 'playbill', evidenceUrls: [validation.playbillUrl],
    },
    why: `Playbill page ${validation.playbillUrl}`,
  };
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
    proposedId: specId, clusterKey: proposal.key, market: proposal.market, reviews: proposal.reviewCount,
    hosts: Object.keys(proposal.hosts || {}), status: HELD_STATUS, specPath,
    reason: 'BRO-9657 auto-draft: add started', decidedAt: new Date(now).toISOString(),
  };
}

/** Replace this cluster's held row (or append). Mutates and returns rows. */
function upsertHeldRow(rows, row) {
  const i = rows.findIndex((r) => r.clusterKey === row.clusterKey && r.status === HELD_STATUS);
  if (i >= 0) rows[i] = row; else rows.push(row);
  return rows;
}

/** apply-orphan-production.js --rehome outcome: ok only on exit 0; otherwise the entry exists but the move is unfinished. */
function rehomeOutcome(status, stdout) {
  const last = String(stdout || '').trim().split('\n').pop() || '';
  if (status !== 0) return { ok: false, added: true, note: `rehome failed (exit ${status}); retried next run. ${last}`.trim() };
  return { ok: true, added: true, note: last || 'rehome ok' };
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

module.exports = {
  pendingClusters, unfinishedAdds, venueNeedle, hasNeedle, freeId, returnEngagementDraft, playbillMarket, playbillDraft, validationDecision,
  parseVote, buildVotePrompt, settleHeld, absorbBaselineKey, addStartedRow, upsertHeldRow, rehomeOutcome, clearOwnSentinel,
  SETTLED_STATUSES, HELD_STATUS, MAX_VOTE_TRIES, VOTE_RETRY_DAYS, FULL_PANEL,
};
