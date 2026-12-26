/**
 * Per-show merge for data/audit/show-review-gap.json (task #893, Coverage
 * Verdict S0).
 *
 * The bug: audit-show-review-gap.js wrote the whole file from just the shows it
 * audited this run. A `--show=X` run — exactly what the newsletter send-day
 * runbook and every "collect the missing reviews" command tell you to run —
 * replaced 24 shows' audited state with 1. newsletter-preflight.js then read
 * that file for review-completeness and saw "no data" for every other featured
 * show, and the checkpoint-driven hourly cron re-audited from scratch.
 *
 * The fix: results are keyed by showId and merged. This run's entries win for
 * the shows it audited; everything else is carried forward with the
 * `computedAt` stamp from the run that produced it. Counts are recomputed over
 * the MERGED set so the summary describes the file, not the run.
 *
 * Retention: carried-forward entries older than `retentionDays` are dropped, so
 * the file converges on the shows still being audited instead of growing
 * forever. Entries this run produced are never dropped.
 *
 * Concurrency, honestly: the audit is the only writer, and the GitHub workflow
 * serializes ITS runs via a concurrency group — but a local terminal run can
 * still overlap a cron run, and last-writer-wins would drop the other run's
 * per-show results. Mitigations live at the call site: the previous file is
 * read at the END of the run — after all fetching, with no await between the
 * read and the write — so the lost-update window is the merge itself rather
 * than the whole multi-minute audit; and the write is a tmp+rename so a reader
 * never sees a torn file.
 * A real cross-process lock is out of S0 scope; if overlapping runs ever
 * become routine this needs the #784/#809 reconciler treatment.
 */

// venue-write-guard-ok: venue is only read into an in-memory classifier context (BRO-6804), never persisted
'use strict';

// Retention must OUTLAST the longest re-audit skip a show can earn, or the file
// evicts shows that are simply not due yet. Closed-and-clean shows skip for 365
// days (gap-audit-freshness MAX_FRESHNESS_SKIP_MS) and most of the back-catalogue
// backlog sits on that cycle — a 45-day retention (the first cut of this) would
// have dropped them ~320 days before their next audit, and gapStateFor would
// then read them as `no-census-yet`. Derived, not guessed, so the two can't
// drift apart silently.
const { MAX_FRESHNESS_SKIP_MS } = require('./gap-audit-freshness');
const { censusVerdict, CI_UNFETCHABLE_OUTLETS } = require('./review-census');
const { classifyGapCandidateUrl } = require('./non-review-url-patterns');
const { censusExclusionReason } = require('./gap-census-noise');
const { titleTokens } = require('./show-title-tokens');
const {
  CENSUS_SCHEMA,
  isPriorProductionCitation,
  currentRunOnly,
  priorProductionOnly,
} = require('./prior-production-citations');
const RETENTION_GRACE_DAYS = 30;
const DEFAULT_RETENTION_DAYS = Math.ceil(MAX_FRESHNESS_SKIP_MS / (24 * 3600 * 1000)) + RETENTION_GRACE_DAYS;

/** Best-effort hostname (no `www.`) for a review URL — the fallback candidate
 * identity when an aggregator-listed URL has no knownOutletId resolved yet. */
function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
}

/**
 * Adapt a show-review-gap `result` (missing/flaggedMisses/citedNoUrl/
 * aggregatorListedUrls) into the census shape censusVerdict() expects, and
 * call it for the verdict + per-candidate states (Coverage Verdict S2, task
 * #906). This is the single source of truth the S0 docstring earmarked for
 * S2: gapStateFor no longer hand-derives complete/incomplete/no-census-yet —
 * it reads `.verdict` off this.
 *
 * Identity: outletId is knownOutletId when the aggregator/dirFile scan
 * resolved one, else the bare hostname. A hostname always carries a dot/TLD
 * so it can never collide with a real canonical outlet id (e.g. "standard" vs
 * "standard.co.uk") — safe to mix within one show's synthetic census even
 * though this never touches the outlet registry.
 *
 * hadAnySource intentionally matches the OLD gapStateFor's `sawReference`
 * (aggregatorArticles.length>0 || aggregatorListedUrls.length>0) rather than
 * also counting citedNoUrl, so this is a drop-in replacement with the same
 * verdict on real data (parity-tested). The one deliberate behavior change is
 * inherited from censusVerdict() itself: an aggregator article that yielded
 * ZERO extractable URLs now reads `no-census-yet` instead of `complete` — the
 * vacuous-truth trap review-census.js's own docstring warns about. The S0
 * blast-radius guard is exactly the safety net for that class of shift.
 *
 * @param {object} result  one audit-show-review-gap.js per-show result
 * @param {object} [opts]  forwarded to censusVerdict (now/clockAnchor/prevCandidates/suppressed/…)
 * @returns {{verdict, missing, suppressedMissing, candidates, liveCount, candidateCount}}
 */
function censusVerdictFor(result, opts = {}) {
  if (!result || typeof result !== 'object') {
    return { verdict: 'no-census-yet', missing: [], suppressedMissing: [], candidates: [], liveCount: 0, candidateCount: 0 };
  }
  const missingUrls = new Set((result.missing || []).map((m) => m.url));
  const flaggedUrls = new Set((result.flaggedMisses || []).map((m) => m.url));
  // BRO-4765: terminal 0-char URLs are in neither missing nor covered. Without this skip the loop below
  // would read "listed by an aggregator and not missing" as covered, a vacuous pass for an outlet we
  // never captured. They are dropped from the census like the aggregator never listed them.
  const unextractableUrls = new Set((result.unextractable || []).map((m) => m && m.url).filter(Boolean));
  // BRO-7497: page vetting removes rejected URLs from missing[], but preserves
  // aggregatorListedUrls as source evidence. Their absence from missing[] is
  // not proof of coverage. Keep these URLs out of every candidate path below;
  // the existing excluded[] entries retain the vetting reason.
  const nonReviewUrls = new Set((result.nonReviewCandidates || []).map((m) => m && m.url).filter(Boolean));
  const entries = [];
  const covered = new Set();
  // One candidate per URL, NOT per host. `covered` stays outlet(host)-level —
  // that is the verdict's input and a second URL from an already-covered outlet
  // must not change complete/incomplete — but the CANDIDATE list is the plan's
  // "every review the system knows about gets exactly one visible state", so an
  // outlet that published two reviewed URLs owes two states. Deduping entries by
  // host here left the sibling URL with no state at all (caught by
  // report-stateless-candidates.js on real data: Time Out + londontheatre on
  // tao-of-glass, nystagereview on les-miserables-arena). Identical repeated URLs
  // still collapse.
  const seenUrls = new Set();
  // BRO-4190: a URL the audit's candidate gate now refuses (show hub, venue
  // listing, interview, write-path-blocked host) is not a candidate in either
  // direction. Rows written before CENSUS_SCHEMA 3 still carry such URLs, and
  // without this skip an unmissed one would count as covered (a vacuous live).
  const isCandidate = (url) => !url || classifyGapCandidateUrl(url).ok;
  const excluded = [];
  const noiseCtx = { show: { title: result.title, category: result.category, venue: result.venue, market: result.market, openingDate: result.openingDate, previewsStartDate: result.previewsStartDate, priorRuns: result.priorRuns }, tokensOf: titleTokens };
  const exclude = (m, kind) => {
    const reason = censusExclusionReason(m, kind, noiseCtx);
    if (reason) excluded.push({ url: m.url || '', host: m.host || hostOf(m.url), reason });
    return !!reason;
  };
  for (const url of (result.aggregatorListedUrls || [])) {
    if (missingUrls.has(url) || flaggedUrls.has(url) || unextractableUrls.has(url) || nonReviewUrls.has(url)) continue;
    if (!isCandidate(url)) continue;
    // BRO-7603: a prior production's review a current roundup also links is not live coverage of THIS run
    // (2022 Vulture/NYT urls were counted live on Downstate). Recorded in `excluded`, never silently dropped.
    if (exclude({ url }, 'listed')) continue;
    const id = hostOf(url);
    if (!id || seenUrls.has(url)) continue;
    seenUrls.add(url);
    covered.add(id);
    entries.push({ outletId: id, outlet: id, critic: 'Unknown', stars: null, url });
  }
  // knownOutletId first (real registry id), then the host field the audit
  // already computed alongside url, then a fresh parse of url as a last
  // resort — a missing/flagged entry must never silently vanish from the
  // census just because none of its identity fields happened to be set.
  //
  // Collision guard (ship-check finding): an UNREGISTERED host (no
  // knownOutletId) falls back to its bare hostname, same as the "covered"
  // loop above. If that host has ONE covered URL and a DIFFERENT missing/
  // flagged URL, both would land on the identical outletId — censusVerdict's
  // covered-set check would then treat the missing citation as covered too,
  // silently masking a real gap (the exact vacuous-truth trap this system
  // exists to prevent). A knownOutletId is curated and safe to collapse on;
  // a bare hostname is not, so give the URL its own identity whenever it
  // would otherwise collide with something already in `covered`.
  const identityFor = (m) => {
    const id = m.knownOutletId || m.host || hostOf(m.url);
    if (!id) return null;
    if (!m.knownOutletId && covered.has(id)) return `${id}::${m.url || 'no-url'}`;
    return id;
  };
  // A prior-production citation is not a CANDIDATE for this run's census
  // either. countsFor already stops them inflating `withGap`/
  // `missingCurrentRun`, but the census is a separate surface and it is the
  // one that reaches people: generate-mobile-show-details.js publishes
  // liveCount/candidateCount to the iOS app, and coverage-digest.js formats
  // them into the owner's morning email. Measured on the live audit file
  // (2026-09-23), 146 shows were still publishing an inflated census —
  // hadestown-west-end-2024 said "8 of 102 known reviews live" with 101 of
  // those candidates from earlier productions; beetlejuice-2025 said "1 of
  // 74" with 80.
  //
  // It is not only a wrong number. These citations are permanently
  // ingest-blocked, so a revival could never reach `complete` however many
  // reviews we collected — the verdict carried no information at all. And
  // because the digest is ratio-sorted and capped at ten, shows whose gap was
  // ENTIRELY prior-production ("Bull Durham: 0 of 3 known reviews live, 3
  // excluded (older production)") sorted above shows with genuinely missing,
  // genuinely fetchable reviews, and pushed them off the list the owner reads.
  //
  // They stay in result.missing/flaggedMisses with their priorRun tag —
  // dropped from the census, not from the file.
  // BRO-6804: rows the audit already proved are not an owed review stay out of the
  // census too, and are RECORDED in `excluded` (never silently dropped).
  for (const m of (result.nonReviewCandidates || [])) {
    excluded.push({ url: m.url || '', host: m.host || hostOf(m.url), reason: m.nonReviewVerdict || 'non-review' });
  }
  for (const m of (result.missing || [])) {
    if (nonReviewUrls.has(m.url)) continue;
    if (isPriorProductionCitation(m)) continue;
    if (!isCandidate(m.url)) continue;
    if (exclude(m, 'missing')) continue;
    const id = identityFor(m);
    if (!id) continue;
    entries.push({ outletId: id, outlet: m.knownOutletId || m.host || id, critic: 'Unknown', stars: null, url: m.url || '' });
  }
  for (const m of (result.flaggedMisses || [])) {
    if (nonReviewUrls.has(m.url)) continue;
    if (isPriorProductionCitation(m)) continue;
    if (!isCandidate(m.url)) continue;
    if (exclude(m, 'flagged')) continue;
    const id = identityFor(m);
    if (!id) continue;
    entries.push({ outletId: id, outlet: m.knownOutletId || m.host || id, critic: 'Unknown', stars: null, url: m.url || '' });
  }
  for (const c of (result.citedNoUrl || [])) {
    if (!c || !c.outletId) continue;
    if (nonReviewUrls.has(c.url)) continue;
    if (isPriorProductionCitation(c)) continue;
    entries.push({ outletId: c.outletId, outlet: c.outletName || c.outletId, critic: 'Unknown', stars: null, url: '' });
  }
  const hadAnySource = (Array.isArray(result.aggregatorArticles) && result.aggregatorArticles.length > 0)
    || (Array.isArray(result.aggregatorListedUrls) && result.aggregatorListedUrls.length > 0);
  const census = { entries, count: entries.length, sourcesPresent: hadAnySource ? ['gap-audit'] : [], hadAnySource };
  const censusOpts = { suppressed: CI_UNFETCHABLE_OUTLETS, clockAnchor: result.openingDate || null, ...opts };
  const v = censusVerdict(census, covered, censusOpts);
  // Stamped so a later run can tell a pre-v2 row from a current one.
  v.censusSchema = CENSUS_SCHEMA;
  v.excluded = excluded;
  // PUBLIC counts are OUTLET-level, deliberately, even though `candidates` is
  // URL-level. The gap audit resolves coverage per HOST (its dirByHost map), so
  // two aggregator-listed URLs from one outlet are both stamped `live` off a
  // single review file — publishing that as "2 of 2 reviews live" would state
  // something we cannot vouch for, and aggregator lists routinely carry a
  // listing page alongside the review (timeout.com/london/theatre/<show>).
  // Distinct outlets is the finest granularity the audit actually knows, and it
  // keeps liveCount ≤ candidateCount stable. Private per-candidate detail keeps
  // full URL resolution for the owner surfaces.
  const distinct = (rows) => new Set(rows.map((c) => c.outletId).filter(Boolean)).size;
  const liveCount = distinct(v.candidates.filter((c) => c.state === 'live'));
  const candidateCount = distinct(v.candidates);
  return { ...v, liveCount, candidateCount };
}

/**
 * Coverage state for one audited show, in the plan's vocabulary
 * (complete | incomplete | no-census-yet). Thin wrapper over
 * censusVerdictFor().verdict — kept as its own export because blast-radius
 * comparisons (stateMap) only ever need the verdict string, never the full
 * per-candidate detail, and never need a clock (verdict itself doesn't read
 * clockAgeHours — only the per-candidate GAP/IN_FLIGHT split does).
 */
function gapStateFor(result) {
  return censusVerdictFor(result).verdict;
}

/** { showId -> state } for a results array — the blast-radius guard's input. */
function stateMap(results) {
  const out = {};
  for (const r of results || []) {
    if (r && r.showId) out[r.showId] = gapStateFor(r);
  }
  return out;
}

/**
 * Per-show state for the review-gap blast-radius guard (BRO-513), as an
 * opaque `verdict:liveCount:candidateCount` string keyed by showId — the
 * shape blastRadiusCheck's stateMap args expect. Unlike stateMap()/
 * gapStateFor() above (the bare verdict word, used by every OTHER consumer
 * of this audit file), this deliberately keeps liveCount/candidateCount
 * alongside the verdict so isRiskyGapChange can tell "the census found a
 * genuine NEW gap" (candidateCount grew, nothing previously live was lost)
 * apart from "we lost coverage we used to have" (liveCount dropped — a
 * broken/partial review-texts checkout makes loadDirFiles() return [] for
 * every show, so previously-`live` outlets read as newly `missing`, the
 * SAME complete → incomplete verdict transition as the benign case). See
 * isRiskyGapChange below and coverage-gate.js's isRiskyChange rationale.
 */
function riskStateMap(results, opts = {}) {
  const out = {};
  const nowMs = opts.now ? new Date(opts.now).getTime() : Date.now();
  const maxAgeMs = (opts.baselineMaxAgeDays ?? BASELINE_MAX_AGE_DAYS) * 86400000;
  for (const r of results || []) {
    if (!r || !r.showId) continue;
    // Prefer the ALREADY-STAMPED censusVerdict (mergeGapAudit computed it once
    // with the run's real `now`/prevCandidates opts, which affect per-candidate
    // live/in-flight classification) over recomputing with default opts here,
    // which could disagree at the margin. Recompute only as a fallback for
    // legacy rows that predate task #906's censusVerdict stamping.
    // A stored verdict is only usable here if the CURRENT candidate rule
    // produced it. The blast-radius guard calls `nextCandidates <
    // prevCandidates` risky — exactly the shape of a rule change (146 of 562
    // shows dropped candidates when prior-production citations stopped
    // counting) — so diffing an old-schema prev against a new-schema next
    // would refuse the write on every run, forever. Normalise both sides and
    // the guard goes back to catching what it is for: real coverage loss.
    const stored = r.censusVerdict;
    // BRO-7497: schema 4 already excludes page-vetted non-reviews, but its
    // writer counted them live via aggregatorListedUrls. Repair only those
    // contradictory baselines, using the same rule as carry-forward below.
    const usable = stored && typeof stored.liveCount === 'number' && stored.censusSchema === CENSUS_SCHEMA
      && !needsCensusMigration(r);
    const cv = usable ? stored : censusVerdictFor(r);
    const liveCount = Number.isFinite(cv.liveCount) ? cv.liveCount : 0;
    const candidateCount = Number.isFinite(cv.candidateCount) ? cv.candidateCount : 0;
    // `:prior-schema` marks a row an older candidate rule produced: the
    // recompute above re-applies only the URL gate, not auditShow's own
    // drops (SERP other-production, BWW dates), so its candidateCount is
    // not comparable and only a liveCount drop is risky (BRO-4190).
    // BRO-7561: `:aged` marks a baseline whose row's computedAt is older than
    // BASELINE_MAX_AGE_DAYS. Only meaningful on the PREVIOUS-file side; see
    // isRiskyGapChange. A missing/unparseable computedAt is NOT aged (fail strict).
    const at = r.computedAt ? new Date(r.computedAt).getTime() : NaN;
    // A quarantined row's computedAt predates its hold, so it must not age itself clean.
    const aged = !r.quarantine && Number.isFinite(at) && Number.isFinite(nowMs) && nowMs - at > maxAgeMs;
    out[r.showId] = `${cv.verdict}:${liveCount}:${candidateCount}${!stored || stored.censusSchema === CENSUS_SCHEMA ? '' : ':prior-schema'}${aged ? ':aged' : ''}`;
  }
  return out;
}

/**
 * URLs the previous audit row's census held, for carry-forward when this run's
 * SERP census is SKIPPED for the show (BRO-5516).
 *
 * The SERP census only runs while a show is inside its opening window and past
 * its cooldown. A re-audit after the window closed therefore rebuilt the
 * census from the aggregators alone, so every census-only candidate vanished:
 * sting-west-end-2026 went complete:3:3 -> no-census-yet:0:0, and eight such
 * shows in one batch tripped the blast-radius guard (38-62%) on every hourly
 * run, quarantining the batch and re-selecting the same stale rows forever.
 * That is a coverage-method change, not coverage lost. Seeding the skipped
 * census with the prior row's candidate URLs lets auditShow re-classify each
 * against the CURRENT reviews, so a real live-review loss still shows.
 *
 * @param {Object|null} prevRow previous audit result row for the show
 * @returns {string[]}
 */
function priorCensusUrls(prevRow) {
  const cands = prevRow && prevRow.censusVerdict && prevRow.censusVerdict.candidates;
  if (!Array.isArray(cands)) return [];
  return [...new Set(cands.map(c => c && c.url).filter(u => typeof u === 'string' && /^https?:\/\//.test(u)))];
}

/**
 * isRiskyChange predicate for blastRadiusCheck({ ... }) over riskStateMap()
 * output: unexplained live losses and a zeroed census are risky; bounded
 * candidate churn, including explained live losses, is tolerated. A verdict word changing while
 * both counts hold or grow (new gap discovered, or a gap got filled) is the
 * audit doing its job and is never risky.
 *
 * Known residual blind spot (adversarial ship-check follow-up): this is
 * cardinality-only, not identity-aware — a run that loses one live outlet
 * while simultaneously gaining a different one nets to an unchanged
 * liveCount and would not register as risky. Accepted: the documented
 * failure modes (dead SERP provider, empty census, partial checkout) zero
 * counts out, they don't swap one outlet's identity for another's, so this
 * doesn't match the guard's actual threat model. A full identity diff would
 * need per-candidate URL comparison, not a per-show scalar blastRadiusCheck
 * can consume — revisit only if a real incident ever shows this shape.
 */
function isRiskyGapChange(prevState, nextState) {
  const counts = (s) => String(s).split(':').slice(1, 3).map(Number);
  const [prevLive, prevCandidates] = counts(prevState);
  const [nextLive, nextCandidates] = counts(nextState);
  const aged = String(prevState).endsWith(':aged');
  if (String(prevState).replace(/:aged$/, '').endsWith(':prior-schema')) return nextLive < prevLive;
  if (prevCandidates > 0 && nextCandidates === 0) return true;
  const liveDrop = prevLive - nextLive;
  const candDrop = prevCandidates - nextCandidates;
  const baseTolerance = candidateDropTolerance(prevCandidates);
  // BRO-7445: a bounded candidate loss can account for the same live loss.
  if (liveDrop > 0 && !(liveDrop <= baseTolerance && candDrop >= liveDrop)) return true;
  // Candidate-only SERP churn also occurs against fresh baselines. Keep the
  // existing aged bound, but apply it only when live coverage is unchanged.
  const tolerance = aged || nextLive === prevLive ? Math.max(1, Math.floor(prevCandidates * 0.25)) : baseTolerance;
  return candDrop > tolerance;
}

/** Baselines older than this many days get candidate drops discounted (BRO-7561). */
const BASELINE_MAX_AGE_DAYS = 7;

/**
 * A SERP census pass is not deterministic: re-running it can return one fewer
 * candidate with no coverage lost (the-bodyguard-tour-2026 2:9 -> 2:8 on
 * 2026-10-24 quarantined it and re-fired the blast-radius alert, BRO-5516).
 * When live coverage increases, shows with 4+ candidates tolerate a single
 * candidate drop. Unchanged live coverage uses the wider bounded rule above.
 */
function candidateDropTolerance(prevCandidates) {
  return prevCandidates >= 4 ? 1 : 0;
}

/**
 * Promote a quarantined show's re-audited state to baseline when the re-audit
 * REPRODUCES the exact state it was quarantined with (BRO-4185).
 *
 * A candidateCount drop is risky to isRiskyGapChange, but correct rule changes
 * produce exactly that (prior-production citation tagging, tighter URL
 * rejection). A quarantined show's row stays at its pre-rule baseline and it
 * is re-selected first every run, so it can never recover: on 2026-09-27, 24
 * of 34 audited shows were the same quarantined repeats, 9 of 16 hourly runs
 * failed, and the rest of the rotation starved. A transient broken input does
 * not reproduce an identical state run after run; a deterministic rule change
 * does. Never confirmed: a liveCount drop (the partial-checkout signature).
 *
 * @param {Object<string,string>} prevStates - riskStateMap of the previous file (audited ids only)
 * @param {Object<string,string>} nextStates - riskStateMap of this run's merged results (audited ids only)
 * @param {Array} prevResults - previous file's result rows (carry `quarantine.nextState`)
 * @returns {{ prevStates: Object<string,string>, confirmed: string[] }}
 */
function confirmQuarantinedStates(prevStates, nextStates, prevResults, opts = {}) {
  const out = { ...prevStates };
  const confirmed = [];
  const settled = [];
  const live = (s) => Number(String(s).split(':')[1]);
  const byId = new Map((prevResults || []).filter(r => r && r.showId).map(r => [r.showId, r]));
  const nowMs = opts.now ? new Date(opts.now).getTime() : Date.now();
  const batchOk = settleBatchHealthy(prevStates, nextStates, byId);
  for (const [id, next] of Object.entries(nextStates || {})) {
    const row = byId.get(id);
    const q = row && row.quarantine;
    if (!q || !(id in out)) continue;
    if (q.nextState === next && live(next) >= live(out[id])) {
      out[id] = next;
      confirmed.push(id);
      continue;
    }
    // Recovered (not risky against its baseline): the normal write takes it; never spend a settle slot on it.
    if (!isRiskyGapChange(out[id], next)) continue;
    if (!batchOk.ok || settled.length >= MAX_SETTLES_PER_RUN) continue;
    const why = settleReason(out[id], q, next, nowMs);
    if (why) {
      out[id] = next;
      confirmed.push(id);
      settled.push({ showId: id, from: prevStates[id], to: next, why });
    }
  }
  return { prevStates: out, confirmed, settled, settleBatch: batchOk };
}

/** Hours a show must stay quarantined before a non-identical re-audit can settle it (BRO-9561). */
const QUARANTINE_SETTLE_HOURS = 6;
/** At most this many held shows settle in one run, so an outage can never re-baseline the file wholesale. */
const MAX_SETTLES_PER_RUN = 10;
/** The batch check needs this many never-held shows audited in the same run. */
const SETTLE_MIN_FRESH = 5;

/**
 * BRO-9561 (second-opinion finding): two runs agreeing is not independent
 * evidence when the fault is persistent (a dead provider or broken checkout
 * gives the same state hour after hour). The independent witness is the rest
 * of the batch: shows that were NOT held, audited by the same run. A broken
 * input hits them too. Settle only when at least SETTLE_MIN_FRESH of them were
 * audited and at most 5% changed riskily against their own baselines.
 */
function settleBatchHealthy(prevStates, nextStates, byId) {
  let fresh = 0;
  let risky = 0;
  for (const [id, next] of Object.entries(nextStates || {})) {
    const row = byId.get(id);
    if (row && row.quarantine) continue;
    if (!prevStates || !(id in prevStates)) continue;
    fresh++;
    if (isRiskyGapChange(prevStates[id], next)) risky++;
  }
  const ok = fresh >= SETTLE_MIN_FRESH && risky <= fresh * 0.05;
  return { ok, fresh, risky };
}

const bare = (s) => String(s).replace(/:aged$/, '');

/**
 * BRO-9561: settle a held show without a person. Exact reproduction (above)
 * almost never happens, because the SERP census is not deterministic
 * (BRO-5516): the quarantined state was 24:28, the next run sees 24:29, and
 * the hold restarts. Shows sat quarantined for weeks and the router escalated
 * the alert to an owner-triage card after 97 repeats.
 *
 * Once a show has been held for QUARANTINE_SETTLE_HOURS, the rest of its
 * batch looks healthy (settleBatchHealthy) and a fresh run AGREES with the
 * state it was held at, accept the new state:
 *   - candidate churn: the re-audit is not risky against the held state, live
 *     coverage did not drop, and candidates kept at least half the baseline;
 *   - a small live drop (at most 1 review, or 10% of live coverage): both runs
 *     report the same lower live count and the show still has live coverage.
 *     A deliberate exclusion (a duplicate dropped, a model vote marking
 *     another production) looks exactly like this.
 * Larger drops, a census that fell to zero and old-schema baselines keep
 * holding: those are pipeline defects for a worker card, never an owner call.
 * @returns {string|null} why it settled, or null to keep holding
 */
function settleReason(prevState, q, next, nowMs) {
  if (String(prevState).replace(/:aged$/, '').endsWith(':prior-schema')) return null;
  const held = q.heldSince || q.since;
  const heldMs = held ? new Date(held).getTime() : NaN;
  if (!Number.isFinite(heldMs) || !Number.isFinite(nowMs)) return null;
  if (nowMs - heldMs < QUARANTINE_SETTLE_HOURS * 3600000) return null;
  const counts = (s) => String(s).split(':').slice(1, 3).map(Number);
  const [prevLive, prevCand] = counts(prevState);
  const [heldLive, heldCand] = counts(q.nextState);
  const [nextLive, nextCand] = counts(next);
  if (![prevLive, prevCand, heldLive, heldCand, nextLive, nextCand].every(Number.isFinite)) return null;
  if ((prevCand > 0 || heldCand > 0) && nextCand === 0) return null;
  // A hold taken on a census that collapsed to zero is no witness for any later state (ship-check, Gemini).
  if (prevCand > 0 && heldCand === 0) return null;
  // Half, not less (ship-check answer): the next run recomputes the census from scratch and a rise is never risky, so a
  // wrongly accepted candidate drop clears itself on the next good run; a tighter bound left real churn held for weeks.
  if (prevCand - nextCand > Math.max(1, Math.floor(prevCand * 0.5))) return null;
  if (isRiskyGapChange(bare(q.nextState), bare(next))) return null;
  if (nextLive >= prevLive) return 'candidate churn agreed by a second run';
  const liveDrop = prevLive - nextLive;
  if (nextLive > 0 && nextLive === heldLive && liveDrop <= Math.max(1, Math.floor(prevLive * 0.1))) {
    return `live coverage ${prevLive} -> ${nextLive} agreed by a second run`;
  }
  return null;
}

/**
 * Split this run's freshly-audited results into the subset safe to persist
 * and the subset blastRadiusCheck flagged as risky (BRO-3002).
 *
 * WHY THIS EXISTS: the checkpoint selects the LEAST-RECENTLY-audited shows
 * each run — which shows land in one batch is unrelated to which of them
 * happen to carry a real new flag. Before this, a batch that mixed a handful
 * of genuinely-changed shows into a much larger set of unrelated ones had its
 * ENTIRE write refused, and the checkpoint rollback (audit-show-review-gap.js)
 * restored ALL of them — including the unrelated majority — to their old
 * timestamps. Next run, the same least-recently-audited selection picks the
 * identical batch again, hits the identical few risky shows, and refuses
 * again — forever. BRO-3002 observed exactly this: the same ~9-show set
 * recurred across three consecutive hourly runs on 2026-09-07, each one
 * comparing against the same 2026-09-05 baseline because no run since had
 * ever been allowed to advance it.
 *
 * Splitting the write lets the unrelated majority's freshness stamps advance
 * normally (so the checkpoint moves on to genuinely-stale shows next run)
 * while the risky subset alone stays parked at its old entry/timestamp —
 * still flagged, still re-selected, still alerting, but no longer able to
 * starve every other show behind it. A batch where EVERY examined show is
 * risky (the actual dead-SERP/empty-census/partial-checkout signature this
 * guard exists to catch) degrades to `safe: []` — i.e. today's full-block
 * behavior, unchanged.
 *
 * @param {Array} results  this run's raw per-show results (pre-merge)
 * @param {string[]} riskyIds  showIds blastRadiusCheck returned as changedIds
 * @returns {{safe: Array, risky: Array}}
 */
function partitionAuditedResults(results, riskyIds) {
  const risky = new Set(riskyIds || []);
  const safe = [];
  const flagged = [];
  for (const r of (results || [])) {
    if (r && r.showId && risky.has(r.showId)) flagged.push(r);
    else safe.push(r);
  }
  return { safe, risky: flagged };
}

/**
 * True when a persisted row's census verdict predates the current candidate
 * rule or contradicts its recorded page exclusions and must be re-derived.
 *
 * A row with NO verdict is left alone: that is a legacy pre-#906 row, and
 * stamping one here would invent a verdict for a show this run never looked
 * at. riskStateMap already recomputes those in place for comparison.
 */
function needsCensusMigration(row) {
  const cv = row && row.censusVerdict;
  if (!cv || typeof cv !== 'object') return false;
  // BRO-7497: this repairs a violation of schema 4's existing exclusion rule,
  // not a new selection policy. Avoid a blanket schema bump: it would also
  // recompute unrelated rows under other rules changed since their last audit.
  const rejected = new Set((row.nonReviewCandidates || []).map(m => m && m.url).filter(Boolean));
  const overlaps = Array.isArray(cv.candidates) && cv.candidates.some(c => c && c.url && rejected.has(c.url));
  if (cv.censusSchema === CENSUS_SCHEMA && !overlaps) return false;
  // Only migrate a row that can actually SUPPORT a rebuilt verdict. The
  // recompute reads the raw arrays, not the stored verdict, so a row whose
  // arrays are absent or empty — a partial write, a truncated carry-forward —
  // would rebuild to `no-census-yet` with candidateCount 0 and silently erase
  // a census that was previously populated. riskStateMap would then normalise
  // the PREVIOUS row the same way and compare zero against zero, so the
  // blast-radius guard could not see the loss either (Codex adversarial
  // review). Refusing to migrate leaves the stale-but-real verdict in place;
  // the show's next real audit rewrites it properly.
  const hasSource = ['missing', 'flaggedMisses', 'citedNoUrl', 'aggregatorListedUrls', 'aggregatorArticles']
    .some((k) => Array.isArray(row[k]) && row[k].length > 0);
  return hasSource;
}

/**
 * Merge this run's results into the previously-persisted audit.
 *
 * @param {Object|null} prevAudit  parsed previous show-review-gap.json (or null)
 * @param {Object} runAudit        this run's audit object ({generatedAt, windowDays, targets, results})
 * @param {Object} [opts]
 * @param {number} [opts.retentionDays=45]
 * @param {string} [opts.now=runAudit.generatedAt]  ISO stamp for this run
 * @param {Set<string>|string[]} [opts.protectedIds]  showIds exempt from the
 *   retention-age drop below, even though this run did not re-audit them.
 *   BRO-3002: a quarantined show's carried-forward entry is otherwise an
 *   ordinary stale row — its computedAt is frozen at the run BEFORE it got
 *   quarantined and never advances (excluded from freshIds every subsequent
 *   run for as long as it stays risky), so once real wall-clock time exceeds
 *   retentionDays it would silently get pruned — "lost", not "parked",
 *   exactly the outcome the quarantine split exists to prevent. The caller
 *   (audit-show-review-gap.js) passes the risky showIds here on every
 *   quarantined-merge call.
 * @returns {Object} merged audit — same shape, plus per-result `computedAt`
 */
function mergeGapAudit(prevAudit, runAudit, opts = {}) {
  const now = opts.now || (runAudit && runAudit.generatedAt) || new Date().toISOString();
  const retentionDays = opts.retentionDays == null ? DEFAULT_RETENTION_DAYS : opts.retentionDays;
  const cutoffMs = Date.parse(now) - retentionDays * 24 * 3600 * 1000;
  const protectedIds = opts.protectedIds instanceof Set ? opts.protectedIds : new Set(opts.protectedIds || []);

  const runResults = Array.isArray(runAudit && runAudit.results) ? runAudit.results : [];
  const freshIds = new Set(runResults.map(r => r && r.showId).filter(Boolean));

  // Keyed by showId, NOT an append list. A duplicate showId — from either side
  // — must collapse to one row, or every merge appends another copy and the
  // counts inflate silently forever.
  const byId = new Map();
  // Keyed lookup into the PRIOR file (not the merged one) so freshly-audited
  // shows can carry each candidate's firstSeenAt forward even though their
  // top-level result is being fully replaced this run.
  const prevById = new Map();
  // 1. carry forward prior entries this run did NOT re-audit, subject to retention
  const prevResults = Array.isArray(prevAudit && prevAudit.results) ? prevAudit.results : [];
  let carried = 0, dropped = 0;
  for (const r of prevResults) {
    if (!r || !r.showId) continue;
    prevById.set(r.showId, r);
    if (freshIds.has(r.showId)) continue;
    // No computedAt (pre-#893 file) → stamp it with the previous run's
    // generatedAt so it ages out normally instead of living forever.
    const stamp = r.computedAt || (prevAudit && prevAudit.generatedAt) || null;
    const stampMs = stamp ? Date.parse(stamp) : NaN;
    // Unparseable/absent stamp → KEEP. Dropping real audited state because a
    // timestamp didn't parse is the wrong direction to fail on this file.
    if (!protectedIds.has(r.showId) && Number.isFinite(stampMs) && Number.isFinite(cutoffMs) && stampMs < cutoffMs) { dropped++; continue; }
    if (!byId.has(r.showId)) carried++;
    // A carried-forward row keeps the verdict it was stamped with, and for a
    // closed-and-clean show its next audit is up to 365 days away
    // (gap-audit-freshness MAX_FRESHNESS_SKIP_MS). So when the candidate RULE
    // changes, re-derive here rather than serving pre-fix numbers to the iOS
    // app and the owner's digest for a year. Anchored to the row's own
    // `stamp`, not to `now`, so live/in-flight classification stays as-of the
    // run that produced it, and prevCandidates carries firstSeenAt forward.
    const carriedRow = stamp ? { ...r, computedAt: stamp } : { ...r };
    if (needsCensusMigration(carriedRow)) {
      // Anchor the recompute to the row's own stamp so live/in-flight
      // classification stays as-of the run that produced it — but ONLY if that
      // stamp is a real date. A truthy-but-unparseable computedAt survives the
      // retention check above (it deliberately keeps rows it cannot date), and
      // feeding it to the classifier as `now` makes every age comparison
      // NaN — an existing GAP silently downgrades to IN_FLIGHT and the schema
      // stamp then stops it ever being retried (Codex adversarial review).
      // Fall back to the run clock, which is always valid.
      const anchorMs = stamp ? Date.parse(stamp) : NaN;
      carriedRow.censusVerdict = censusVerdictFor(carriedRow, {
        now: Number.isFinite(anchorMs) ? stamp : now,
        prevCandidates: (r.censusVerdict && r.censusVerdict.candidates) || [],
      });
    }
    byId.set(r.showId, carriedRow);
  }
  // 2. this run's entries win, stamped now (last write per showId wins).
  // censusVerdict (task #906) is (re)computed here — carried-forward entries
  // above keep whatever verdict they were stamped with the run that produced
  // them; only freshly-audited results get a new one, with firstSeenAt
  // continuity from the previous run's candidates for the SAME show.
  for (const r of runResults) {
    if (!r || !r.showId) continue;
    const prevCandidates = (prevById.get(r.showId) && prevById.get(r.showId).censusVerdict
      && prevById.get(r.showId).censusVerdict.candidates) || [];
    const cv = censusVerdictFor(r, { now, prevCandidates });
    byId.set(r.showId, { ...r, censusVerdict: cv, computedAt: now });
  }

  const merged = [...byId.values()].sort((a, b) => String(a.showId).localeCompare(String(b.showId)));

  return {
    generatedAt: now,
    windowDays: runAudit && runAudit.windowDays,
    // `targets` describes THIS run; `results` describes the whole file.
    targets: runAudit && runAudit.targets,
    auditedThisRun: runResults.length,
    carriedForward: carried,
    prunedStale: dropped,
    retentionDays,
    counts: countsFor(merged),
    results: merged,
  };
}

// BRO-3928: a citation belonging to an earlier production of the same title
// (`m.priorRun === true`, stamped by audit-show-review-gap.js's production-
// identity checks — a prior-run BWW/Playbill roundup, a stale-year Show Score
// URL, a WE reference row citing the earlier run) is PERMANENTLY ingest-
// blocked by design (gap-ingest-policy.js) — it is never a gap in THIS
// production. The audit already computed and tagged this correctly; these
// headline counts just never read the tag, so a revival with a well-cited
// prior production (Cats, Kimberly Akimbo, The Cherry Orchard, Golden Boy)
// summed those old citations into `totalMissing`/`withGap` and read as
// catastrophically incomplete. `currentRun` keeps only actionable entries;
// prior-production citations are tallied separately, informational only —
// they must never feed `withGap`/`missingCurrentRun`/`--fail-on-gap`.
// The rule itself lives in prior-production-citations.js so that every surface
// that counts these — countsFor here, the audit's per-show summary and
// checkpoint, the census candidate pool below, newsletter pre-send — asks the
// same function. It was already correct in five scattered places and wrong in
// the two a human reads; a sixth local copy is how that recurs.
const currentRun = currentRunOnly;
const priorRunOnly = priorProductionOnly;

/** Recompute the summary counts over an arbitrary results array. */
function countsFor(results) {
  const rs = results || [];
  return {
    withGap: rs.filter(r => currentRun(r.missing).length + currentRun(r.flaggedMisses).filter(m => !(m && m.confirmedNonReview)).length + currentRun(r.citedNoUrl).length > 0).length,
    missingCurrentRun: rs.reduce((a, r) => a + currentRun(r.missing).length, 0),
    totalCitedNoUrl: rs.reduce((a, r) => a + currentRun(r.citedNoUrl).length, 0),
    totalFlaggedMisses: rs.reduce((a, r) => a + currentRun(r.flaggedMisses).filter(m => !(m && m.confirmedNonReview)).length, 0),
    // priorRun-excluded to match totalFlaggedMisses: a prior-production
    // flaggedMiss can carry `recoverable: true` (auditShow sets it from the
    // file's own empty-body state, before priorRun tagging runs), but the
    // ingest loop's recBlockedPred permanently blocks recovery on it — so
    // counting it here would advertise a "recoverable" gap that never
    // actually recovers (Codex adversarial review, BRO-3928).
    totalRecoverable: rs.reduce((a, r) => a + currentRun(r.flaggedMisses).filter(m => m && m.recoverable).length, 0),
    totalRecovered: rs.reduce((a, r) => a + (Array.isArray(r.recoveryResults) ? r.recoveryResults.filter(x => x && x.recovered).length : 0), 0),
    // BRO-4971: flaggedMisses split by who excluded them. automatedExcludedListed
    // counts rows marked reverify (automated exclusion, current-run round-up listing).
    humanExcluded: rs.reduce((a, r) => a + currentRun(r.flaggedMisses).filter(m => m && m.exclusion === 'humanExcluded').length, 0),
    automatedExcluded: rs.reduce((a, r) => a + currentRun(r.flaggedMisses).filter(m => m && m.exclusion === 'automatedExcluded').length, 0),
    automatedExcludedListed: rs.reduce((a, r) => a + currentRun(r.flaggedMisses).filter(m => m && m.reverify === true).length, 0),
    // Informational only — never gates withGap/--fail-on-gap. Reported
    // separately in the run Summary so a revival's prior-production citations
    // are visible without inflating the actionable number.
    priorProductionCitations: rs.reduce((a, r) => a + priorRunOnly(r.missing).length + priorRunOnly(r.flaggedMisses).length + priorRunOnly(r.citedNoUrl).length, 0),
  };
}

// withFileLock used to live here, scoped (per its old docstring) to this
// file's merge. Task #923: it now also locks gap-audit-checkpoint.json, an
// unrelated file, so it moved to lib/file-lock.js — a lock helper whose
// docstring names one file while guarding a different one is exactly the kind
// of drift that hides a missing lock call at the next site. Re-exported here
// so existing `require('./gap-audit-merge').withFileLock` call sites keep
// working.
const { withFileLock } = require('./file-lock');

/**
 * Add each prior-census URL that `vet` still accepts to `target` (BRO-5516).
 * Applied whether the SERP census ran or was skipped: a re-run SERP pass is
 * non-deterministic, so without the union a candidate can vanish between runs
 * and trip the blast-radius candidateCount guard.
 * @returns {number} URLs added or already present
 */
function seedPriorCensusUrls(target, urls, vet) {
  let n = 0;
  for (const u of (urls || [])) {
    const ok = vet(u);
    if (ok) { target.add(ok); n++; }
  }
  return n;
}

const BLAST_RADIUS_ALERT_KEY = 'review-gap:blast-radius-refused';

/**
 * Alert-ledger keys to close after a run (BRO-5516). The blast-radius alert
 * was only ever opened: no code path resolved it, so after the quarantine
 * backlog drained the condition stayed 'open' for the router's 168h
 * absence window and the card's check-alert-condition-absent VERIFY could not
 * pass. A real (non-dry) run whose guard did NOT refuse proves the condition
 * is not firing; callers pass the result to resolveQuietConditions, which
 * still only resolves a key unseen for the incident gap, so a flapping
 * refusal stays one incident.
 */
/**
 * BRO-7568: "id: prev -> next" for the shows the blast-radius guard flagged, so a
 * refused run's discarded states survive in its log and alert. Pure; first 20.
 */
function formatBlastStateDiff(changedIds, prevStates, nextStates, limit = 20) {
  const get = (m, id) => (m instanceof Map ? m.get(id) : m && m[id]);
  return (changedIds || []).slice(0, limit).map((id) => `${id}: ${get(prevStates, id) ?? '?'} -> ${get(nextStates, id) ?? '?'}`).join('; ');
}

function blastRadiusClearedKeys(blast, { dryRun = false } = {}) {
  return (!dryRun && blast && blast.ok === true) ? [BLAST_RADIUS_ALERT_KEY] : [];
}

module.exports = {
  BLAST_RADIUS_ALERT_KEY, blastRadiusClearedKeys, formatBlastStateDiff,
  priorCensusUrls, seedPriorCensusUrls, mergeGapAudit, countsFor, gapStateFor, censusVerdictFor, stateMap, riskStateMap, isRiskyGapChange, BASELINE_MAX_AGE_DAYS, confirmQuarantinedStates, settleReason, settleBatchHealthy, QUARANTINE_SETTLE_HOURS, MAX_SETTLES_PER_RUN, partitionAuditedResults, withFileLock, DEFAULT_RETENTION_DAYS, CENSUS_SCHEMA, needsCensusMigration };
