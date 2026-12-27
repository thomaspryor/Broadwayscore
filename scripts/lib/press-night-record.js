'use strict';

/**
 * press-night-record.js — pure logic for the per-night press-night record (BRO-5912).
 *
 * One JSON file per show per press night (data/audit/press-night/<show>-<night>.json)
 * answers "how fast did the night go?" from the DEPLOYED site, the only source that
 * matches what a reader sees and that no writer has to remember to log. A probe
 * samples https://broadwayscorecard.com/data/shows/<id>.json every few minutes from
 * the embargo, and this module turns those samples into:
 *   firstLiveAt / lastLiveAt / liveCountAt{1h,2h,6h}  (the new per-review first-live series)
 *   perReview[] and dropped[]                         (stability)
 *   reference{2h,end}                                 (census coverage, via review-census.js)
 *   a pass/fail/unknown verdict against the plan's gates (evaluateCheck)
 *
 * PUBLIC DATA ONLY. Every field comes from the public show JSON or from outlet ids in
 * the census, never review text or private fields, so `--check` works from a fresh
 * public checkout.
 *
 * "Unknown" is a first-class answer. A missing census, a date-only publish time or a
 * night with no samples must never read as a pass (the BRO-4210 / BRO-3260 closures
 * happened because absence of evidence looked like success).
 *
 * Pure: no network, no clock reads except through injected `now`/`sleep`.
 */

const SCHEMA_VERSION = 1;
const OFFSET_HOURS = [1, 2, 6];

const {
  EMBARGO_HOUR_LOCAL, marketEmbargoAt, embargoOverrideProblem, embargoOverrideReachWarning, embargoInfo, embargoAssumed, pressNightDate, defaultEmbargoAt, classifyEmbargo, shiftDay,
} = require('./press-night-embargo');

// The probe waits until embargo - PROBE_LEAD_MIN (press-night-probe.yml) and starts the lane shadow then.
const PROBE_LEAD_MIN = 30;
// Grading: a first lane discovery more than this after the assumed embargo means the release was later.
const LATE_RELEASE_MIN = 30;

// sameNight*: BRO-6070. Files first seen between nightStartH before and sameNightEndH after the embargo
// are "of the night"; those seen by +2h must be live at +2h, later ones within lateLiveWithinMin of first seen.
const DEFAULT_GATES = { firstLiveWithinMin: 30, coverage2h: 0.8, lateLiveWithinMin: 30, nightStartH: 4, sameNightEndH: 3 };

const MIN = 60000;
const HOUR = 3600000;

/**
 * Is this show's press night close enough for the orchestrator to start the probe now?
 * The effective press-night embargo counts, and the dispatch window is
 * [embargo - leadMin, embargo + lateMin]. Wide on purpose: the orchestrator marks later runs
 * of the same market redundant, so the one run that fires first must catch the night even
 * with GitHub's cron delay; a late start still yields a (baseline-flagged) record. The embargo is the
 * show's reviewEmbargoAt when set (BRO-6614), so the window moves with it.
 * Returns {showId, night, market, embargoAt} or null.
 */
function probeDue(show, nowMs, { leadMin = 150, lateMin = 180 } = {}) {
  if (!show || !show.openingDate || show.category === 'tour') return null;
  const embargoAt = defaultEmbargoAt(show);
  if (!embargoAt) return null;
  const embMs = new Date(embargoAt).getTime();
  if (nowMs < embMs - leadMin * MIN || nowMs > embMs + lateMin * MIN) return null;
  return { showId: show.id || show.slug, night: pressNightDate(show), market: show.category, embargoAt };
}

/** Shared record-construction inputs for the probe CLI, including explicit workflow timestamps. */
function probeEmbargo(show, night, explicitAt = null) {
  const ownNight = show && pressNightDate(show) === night;
  const at = explicitAt || (ownNight ? defaultEmbargoAt(show) : null);
  return { at, source: ownNight && at ? classifyEmbargo(show, at) : 'manual' };
}

function recordPath(dir, showId, night) {
  return `${dir.replace(/\/$/, '')}/${showId}-${night}.json`;
}

function emptyRecord({ showId, night, market = null, embargoAt, embargoSource = null, intervalMin = 5 }) {
  return {
    schemaVersion: SCHEMA_VERSION,
    showId,
    night,
    market,
    embargoAt,
    ...(embargoSource ? { embargoSource } : {}),
    probe: { startedAt: null, endedAt: null, intervalMin, samples: 0, failedSamples: 0, lastSampleAt: null, lastOkSampleAt: null },
    firstLiveAt: null,
    firstLiveBaseline: false, // reviews were already live at the first sample, so firstLiveAt is an upper bound
    lastLiveAt: null,
    liveCount: 0,
    liveCountAt: { '1h': null, '2h': null, '6h': null },
    liveCountSampleAt: { '1h': null, '2h': null, '6h': null }, // when each count was actually taken
    firstOutletPublishAt: { at: null, precision: 'unknown', source: 'prod-rv-publishDate', tierScope: null },
    perReview: [],
    dropped: [],
    reference: {},
    // BRO-6652: hand fixes inside the night window. Stamped from the start, so an empty list means "none",
    // and a record without the field (older than the stamp) never counts as passed on its own.
    manualActions: [],
  };
}

// Same identity as lib/dedup-by-critic.js for every named critic, so counts agree with verify-opening-night-live.js.
// An unbylined row keeps the legacy 'unknown' key here (dedup-by-critic.js uses '__unknown__'): this key is persisted in
// press-night records, so changing it would strand saved drops (BRO-8104 review). Real data has 0 critics named 'Unknown'.
function reviewKey(r) {
  const outlet = String(r.outlet || 'unknown').toLowerCase();
  const critic = String(r.critic || 'unknown').toLowerCase();
  return `${outlet}|${critic}`;
}

function tierNum(t) {
  if (t == null) return null;
  const n = parseInt(String(t).replace(/\D/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

function publishPrecision(d) {
  if (!d) return 'unknown';
  return /T\d{2}:\d{2}/.test(String(d)) ? 'exact' : 'approx';
}

function toMs(iso) {
  // BRO-8878: new Date(null) is the 1970 epoch, not invalid. A missing time is unknown, never "1970" (a ledger-only lane
  // import stamped startedAt 1970, which made the shadow look like it had polled since before any embargo).
  if (iso == null || iso === '') return null;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Fold one prod sample into the record (mutates and returns it).
 * @param {object} rec
 * @param {{at:string, reviews:Array|null}} sample  reviews = decodeSlimShow(json).reviews;
 *        null means the fetch failed or the page 404'd (counted, never read as "zero live").
 */
function applySample(rec, sample) {
  const at = sample.at;
  const atMs = toMs(at);
  rec.probe.samples += 1;
  if (!rec.probe.startedAt) rec.probe.startedAt = at;
  rec.probe.lastSampleAt = at;
  if (!Array.isArray(sample.reviews)) {
    rec.probe.failedSamples += 1;
    return rec;
  }
  const prevOk = rec.probe.lastOkSampleAt;
  rec.probe.lastOkSampleAt = at;

  const first = rec.probe.samples - rec.probe.failedSamples === 1;
  const byKey = new Map(rec.perReview.map((p) => [p.key, p]));
  const liveKeys = new Set();
  for (const r of sample.reviews) {
    const key = reviewKey(r);
    liveKeys.add(key);
    let p = byKey.get(key);
    if (!p) {
      p = {
        key,
        outlet: r.outlet || null,
        critic: r.critic || null,
        // Public article identity lets later audits distinguish byline changes from real losses.
        ...(r.url ? { url: r.url } : {}),
        tier: tierNum(r.tier),
        publishAt: r.date || null,
        publishPrecision: publishPrecision(r.date),
        firstLiveAt: at,
        prevOkSampleAt: prevOk, // the last sample that saw the site without it: it went live in (prevOk, at]
        baseline: first,
        liveNow: true,
      };
      byKey.set(key, p);
      rec.perReview.push(p);
    } else {
      p.liveNow = true;
      if (!p.url && r.url) p.url = r.url;
      // Keep the most precise publish time seen (a rebuild can upgrade date-only to a timestamp).
      const prec = publishPrecision(r.date);
      if (prec === 'exact' && p.publishPrecision !== 'exact') { p.publishAt = r.date; p.publishPrecision = prec; }
    }
  }

  // Rename: a critic/outlet label filled in mid-night (null -> name) changes the key of a
  // review that never left. Pair a vanished entry with a new one only when it is the single
  // candidate on both sides for that outlet; anything ambiguous stays a drop.
  const fresh = rec.perReview.filter((p) => p.firstLiveAt === at && !p.renamedFrom && p.liveNow && !p.pairChecked);
  for (const np of fresh) {
    np.pairChecked = true;
    // BRO-7900: compare canonical outlet ids, so a display-name fix mid-night ("columbiaspectator" ->
    // "Columbia Daily Spectator") pairs as a rename instead of reading as a drop plus a new review.
    // Same label: old rule (any critic change, e.g. null -> name). Different label, same outlet id: the critics
    // must agree or one side be unbylined, so two critics under an alias (NY Mag / Vulture) never merge.
    const label = (x) => String(x || '').toLowerCase();
    const unbylined = (c) => !c || label(c) === 'unknown';
    const pairs = (q, n) => label(q.outlet) === label(n.outlet)
      || (outletIdentity(q.outlet) === outletIdentity(n.outlet)
        && (label(q.critic) === label(n.critic) || unbylined(q.critic) || unbylined(n.critic)));
    const gone = rec.perReview.filter((q) => q !== np && q.liveNow && !liveKeys.has(q.key) && pairs(q, np));
    const sameOutletNew = fresh.filter((f) => pairs(gone[0] || np, f));
    if (gone.length === 1 && sameOutletNew.length === 1) {
      const q = gone[0];
      q.renamedFrom = q.key;
      q.key = np.key;
      q.outlet = np.outlet;
      q.critic = np.critic;
      if (np.url) q.url = np.url;
      q.liveNow = true;
      if (np.publishPrecision === 'exact' && q.publishPrecision !== 'exact') { q.publishAt = np.publishAt; q.publishPrecision = np.publishPrecision; }
      rec.perReview.splice(rec.perReview.indexOf(np), 1);
    }
  }
  for (const p of rec.perReview) delete p.pairChecked;

  // Drops: seen live before, absent now. Restoration closes the entry.
  for (const p of rec.perReview) {
    if (liveKeys.has(p.key)) {
      const open = rec.dropped.find((d) => d.key === p.key && !d.restoredAt);
      if (open) open.restoredAt = at;
    } else if (p.liveNow) {
      p.liveNow = false;
      rec.dropped.push({ key: p.key, outlet: p.outlet, critic: p.critic, ...(p.url ? { url: p.url } : {}), firstLiveAt: p.firstLiveAt, droppedAt: at, restoredAt: null });
    }
  }

  const prevCount = rec.liveCount;
  rec.liveCount = liveKeys.size;
  if (rec.liveCount > 0 && !rec.firstLiveAt) {
    rec.firstLiveAt = at;
    rec.firstLiveBaseline = first;
  }
  if (rec.liveCount > prevCount) rec.lastLiveAt = at;

  const embMs = toMs(rec.embargoAt);
  if (embMs != null && atMs != null) {
    for (const h of OFFSET_HOURS) {
      const k = `${h}h`;
      if (rec.liveCountSampleAt[k] == null && atMs >= embMs + h * HOUR) {
        // A sample taken long after the mark (late start, failed fetches) is not "the count at +Nh".
        const lateMs = atMs - (embMs + h * HOUR);
        rec.liveCountSampleAt[k] = at;
        if (lateMs <= 2 * (rec.probe.intervalMin || 5) * MIN) rec.liveCountAt[k] = rec.liveCount;
      }
    }
  }

  rec.firstOutletPublishAt = firstOutletPublish(rec);
  return rec;
}

/**
 * Earliest publish time among the first-tier (T1/T2) live reviews. Only reviews that
 * went live carry a publish time here, and only ~5% of them carry a clock time, so the
 * result says how sure it is: precision 'exact' | 'approx' (date only) | 'unknown'.
 */
function firstOutletPublish(rec) {
  // A preview-period review (published days before the night) is not "the first outlet publish" of the night.
  const withDate = rec.perReview.filter((p) => p.publishAt && isNightReview(p, rec.night));
  let pool = withDate.filter((p) => p.tier != null && p.tier <= 2);
  let tierScope = 'T1-T2';
  if (!pool.length) { pool = withDate; tierScope = withDate.length ? 'any' : null; }
  const exact = pool.filter((p) => p.publishPrecision === 'exact');
  const source = 'prod-rv-publishDate';
  if (exact.length) {
    const best = exact.reduce((a, b) => (toMs(a.publishAt) <= toMs(b.publishAt) ? a : b)); // mixed offsets: compare instants
    return { at: best.publishAt, precision: 'exact', source, tierScope };
  }
  if (pool.length) {
    const best = pool.reduce((a, b) => (a.publishAt <= b.publishAt ? a : b));
    return { at: best.publishAt, precision: 'approx', source, tierScope };
  }
  return { at: null, precision: 'unknown', source, tierScope };
}

/**
 * Is this review part of the press night (published on/after the night), as opposed to a
 * preview-period review that was live long before the embargo (BRO-6067: singleticket,
 * published 10-05, made every review "already live at the first sample")? A review with no
 * publish date counts only if the probe saw it go live (not at the first sample).
 */
function isNightReview(p, night, graceDays = 0) {
  if (!night) return true;
  if (p.publishAt) return String(p.publishAt).slice(0, 10) >= shiftDay(night, -graceDays);
  return !p.baseline;
}

// BRO-7892: a review dated up to NEAR_PRIOR_GRACE_DAYS before the night (a UK outlet's evening-before post, a studio's final-preview
// piece) that the pipeline first saw INSIDE the night window is still a press-night review. Its live time counts.
// Anything older (BRO-6067: singleticket, published weeks before) stays preview-period and proves nothing.
const NEAR_PRIOR_GRACE_DAYS = 2;

// A review published more than a year before the press night cannot be this production's (BRO-6819: 2018 HuffPost/
// Observer pages of an earlier Tosca were live at the first sample, then the rebuild purged them and deleted the
// files, so the file snapshot could not prove the exclusion). Its disappearing is not a press-night instability.
const PRIOR_RUN_DAYS = 365;
function isPriorRunReview(p, night) {
  if (!p || !p.publishAt || !night) return false;
  const pub = toMs(String(p.publishAt).slice(0, 10)), n = toMs(night);
  return pub != null && n != null && n - pub > PRIOR_RUN_DAYS * 24 * HOUR;
}

function outletIdOf(name) {
  if (!name) return null;
  const { normalizeOutlet } = require('./review-normalization');
  return normalizeOutlet(String(name)) || null;
}

/** Canonical outlet id, falling back to the lowercased label when the registry does not know it. */
const OUTLET_IDENTITY_CACHE = new Map(); // normalizeOutlet is ~0.6 ms for labels the registry does not know
function outletIdentity(name) {
  const k = String(name || '');
  if (!OUTLET_IDENTITY_CACHE.has(k)) OUTLET_IDENTITY_CACHE.set(k, outletIdOf(k) || k.toLowerCase());
  return OUTLET_IDENTITY_CACHE.get(k);
}

/**
 * BRO-7900: true when the drop is a relabel: in the same sample the review vanished, a review with the same
 * canonical outlet and critic appeared under another key (and, for the gate, is still live).
 */
function isRelabelDrop(rec, d, { requireLiveNow = false } = {}) {
  const critic = String(d.critic || '').toLowerCase();
  const outlet = outletIdentity(d.outlet);
  if (!critic || !outlet) return false; // no byline: two reviews from one outlet cannot be told apart
  return (rec.perReview || []).some((p) => p.key !== d.key && p.firstLiveAt === d.droppedAt
    && (!requireLiveNow || p.liveNow)
    && String(p.critic || '').toLowerCase() === critic && outletIdentity(p.outlet) === outlet);
}
/**
 * BRO-9600: true when an unbylined row dropped because the site caught up with the byline of the same review,
 * which was already live under its named key (stale static "Guardian / Unknown" next to the overlay's
 * "Guardian / Brian Logan"; the next deploy keeps only the named row). No new key appears in the drop
 * sample, so isRelabelDrop cannot see it. Proof that the two rows are one article, either:
 *   - both rows carry a URL and the URLs normalise equal, or
 *   - the file snapshot lists exactly one review file for that outlet, its critic is the named row's, and both
 *     rows show the same publish date and tier.
 * The named row must have been live at or before the drop and still be live (or, with asOfMs, not
 * dropped by then). An outlet with two files, or no proof, stays a drop.
 */
function isSupersededUnbylinedDrop(rec, d, { asOfMs = null } = {}) {
  const lc = (x) => String(x || '').trim().toLowerCase();
  if (lc(d.critic) && lc(d.critic) !== 'unknown') return false;
  const outlet = outletIdentity(d.outlet);
  const dropMs = toMs(d.droppedAt);
  if (!outlet || dropMs == null) return false;
  const files = ((rec.fileState && rec.fileState.files) || []).filter((f) => f.outletId && outletIdentity(f.outletId) === outlet);
  const soleFileCritic = files.length === 1 ? lc(files[0].critic) : null;
  const dropRow = (rec.perReview || []).find((p) => p.key === d.key) || {};
  const dUrl = d.url || dropRow.url || null;
  let normUrl = null;
  const norm = (u) => {
    if (!normUrl) normUrl = require('./review-normalization').normalizeUrl;
    return normUrl(String(u));
  };
  const stillLive = (p) => {
    if (asOfMs == null) return p.liveNow === true;
    return !(rec.dropped || []).some((x) => x.key === p.key && toMs(x.droppedAt) <= asOfMs && (!x.restoredAt || toMs(x.restoredAt) > asOfMs));
  };
  return (rec.perReview || []).some((p) => {
    if (p.key === d.key) return false;
    const c = lc(p.critic);
    if (!c || c === 'unknown' || outletIdentity(p.outlet) !== outlet) return false;
    const liveMs = toMs(p.firstLiveAt);
    if (liveMs == null || liveMs > dropMs || !stillLive(p)) return false;
    if (dUrl && p.url) return norm(dUrl) === norm(p.url);
    // No URLs: the sole file proves the outlet has one review, and the twin must agree on what readers saw
    // (publish date, tier), so a different article that happened to be deleted is not waved through.
    return soleFileCritic != null && soleFileCritic === c
      && (dropRow.publishAt || null) === (p.publishAt || null) && (dropRow.tier ?? null) === (p.tier ?? null);
  });
}
const isLiveUnderNewLabel = (rec, d) => isRelabelDrop(rec, d, { requireLiveNow: true }) || isSupersededUnbylinedDrop(rec, d);
/** A drop that is not a loss as of asOfMs (relabel or superseded unbylined twin). One predicate for every timeline reader. */
const isRelabelAsOf = (rec, d, asOfMs) => isRelabelDrop(rec, d) || isSupersededUnbylinedDrop(rec, d, { asOfMs });

/**
 * Outlets whose only review files the rebuild excludes (wrong-show / wrong-production / syndicated copy),
 * proven by the file snapshot. An outlet with any includable file is not excluded. BRO-6811: the same view
 * serves the stability gate and first-live, so a review the rebuild drops cannot grade either.
 */
function excludedOutletSet(rec) {
  const files = (rec.fileState && rec.fileState.files) || [];
  const out = new Set();
  for (const f of files) if (!f.includable && f.outletId) out.add(f.outletId);
  for (const f of files) if (f.includable && f.outletId) out.delete(f.outletId);
  return out;
}

/**
 * When the first review of the night went live, merging the probe's per-review series with
 * the lane shadow's finer (2 min) site-live times. Returns {at, lowerAt, outlet, source, baseline} or null.
 * lowerAt is the previous poll: the review went live in (lowerAt, at].
 */
function firstNightLive(rec) {
  const intervalMs = (rec.probe && rec.probe.intervalMin ? rec.probe.intervalMin : 5) * MIN;
  const embMs = toMs(rec.embargoAt);
  const excludedOutlets = excludedOutletSet(rec);
  const notExcluded = (name) => !excludedOutlets.has(outletIdOf(name));
  const night = rec.perReview.filter((p) => isNightReview(p, rec.night) && notExcluded(p.outlet));
  const nightOutlets = new Set(night.map((p) => outletIdOf(p.outlet)).filter(Boolean));
  const previewOutlets = new Set(rec.perReview.filter((p) => !isNightReview(p, rec.night)).map((p) => outletIdOf(p.outlet)).filter(Boolean));
  const cands = [];
  // Lower bound = the last poll that saw the site without the review. Older records lack prevOkSampleAt:
  // two intervals back is safe only when no sample failed; otherwise nothing bounds it below but the embargo.
  const probeLower = (p, ms) => {
    if (p.prevOkSampleAt !== undefined) return p.prevOkSampleAt ? toMs(p.prevOkSampleAt) : embMs;
    return rec.probe && rec.probe.failedSamples === 0 ? ms - 2 * intervalMs : embMs;
  };
  for (const p of night) {
    const ms = toMs(p.firstLiveAt);
    if (ms != null) cands.push({ ms, lowerMs: Math.min(ms, probeLower(p, ms)), outlet: p.outlet, source: 'probe', baseline: !!p.baseline });
  }
  const ls = rec.laneShadow;
  if (ls && Array.isArray(ls.liveFirstSeen)) {
    // Same rule for the shadow's 2-minute polls: a failed poll leaves no lower bound.
    const pollMs = ls.pollFailures === 0 ? 2 * (ls.pollMin || 2) * MIN : null;
    for (const r of ls.liveFirstSeen) {
      const ms = toMs(r.at);
      if (ms == null) continue;
      const oid = outletIdOf(r.outlet);
      if (oid && excludedOutlets.has(oid)) continue;
      // A shadow row is a night review if the probe knows it as one; otherwise only if it appeared after the
      // embargo and is not a preview-period outlet the probe already saw.
      const isNight = (oid && nightOutlets.has(oid)) || (embMs != null && ms >= embMs && !(oid && previewOutlets.has(oid)));
      // The shadow's first poll is a bound too (the review may have been live before it started).
      if (isNight) cands.push({ ms, lowerMs: pollMs != null ? ms - pollMs : Math.min(ms, embMs), outlet: r.outlet, source: 'lane-shadow', baseline: !!r.baseline });
    }
  }
  if (!cands.length) return null;
  cands.sort((a, b) => a.ms - b.ms || (a.baseline - b.baseline));
  const c = cands[0];
  return { at: new Date(c.ms).toISOString(), lowerAt: new Date(c.lowerMs).toISOString(), outlet: c.outlet, source: c.source, baseline: c.baseline };
}

/**
 * Fold a lane-shadow artifact (opening-night-lane-live.yml shadow job: shadow-report.json,
 * live-first-seen.jsonl, ledger/<show>-<night>.jsonl) into the record. Public fields only:
 * outlet names, review URLs and times. The earliest lane discovery is an upper bound on the
 * first outlet publish (a review cannot be found before it is published).
 */
function laneShadowFrom({ report = null, liveRows = [], ledgerRows = [], importedAt = null, runId = null }) {
  const startedMs = report && Number.isFinite(Number(report.startedAt)) ? Number(report.startedAt) : toMs(report && report.startedAt);
  const firstPoll = liveRows.reduce((m, r) => (Number.isFinite(r.at) && r.at < m ? r.at : m), Infinity);
  const startMs = startedMs != null ? startedMs : firstPoll;
  const liveFirstSeen = liveRows
    .filter((r) => r && Number.isFinite(r.at))
    .map((r) => ({ outlet: r.outlet || null, url: r.url || null, at: new Date(r.at).toISOString(), baseline: r.at - startMs < 3 * MIN }));
  const discovered = ledgerRows.filter((r) => r && r.stage === 'discovered' && toMs(r.at) != null);
  const firstDiscoveredAt = discovered.length ? discovered.map((r) => r.at).sort()[0] : null;
  const discoveredByOutlet = {};
  const publishedByOutlet = {};
  const roundups = new Set();
  for (const r of discovered) {
    const url = (r.meta && r.meta.url) || r.reviewKey;
    let oid = null;
    try { const { resolveOutletFromUrl } = require('./review-normalization'); const x = resolveOutletFromUrl(url); oid = x && x.outletId; } catch (_) { oid = null; }
    if (oid && (!discoveredByOutlet[oid] || r.at < discoveredByOutlet[oid])) discoveredByOutlet[oid] = r.at;
    if (r.meta && r.meta.adapter === 'bww-roundup' && /^https?:\/\//.test(r.meta.via || '')) roundups.add(r.meta.via);
    // BRO-8905: the outlet page's own publish instant. Kept only when it is a real instant that is not after the lane's
    // own discovery of it (a page cannot be found before it is published), so a bad parse cannot invent a late start.
    const pubMs = toMs(r.meta && r.meta.publishedAt);
    const outletKey = (r.meta && r.meta.outletId) || oid;
    if (outletKey && pubMs != null && /T\d{2}:\d{2}/.test(String(r.meta.publishedAt)) && pubMs <= toMs(r.at) && (!publishedByOutlet[outletKey] || pubMs < toMs(publishedByOutlet[outletKey]))) {
      publishedByOutlet[outletKey] = new Date(pubMs).toISOString();
    }
  }
  return {
    importedAt, runId,
    startedAt: Number.isFinite(startMs) ? new Date(startMs).toISOString() : null,
    pollMin: 2,
    pollFailures: report && Number.isFinite(Number(report.livePollFailures)) ? Number(report.livePollFailures) : null,
    firstDiscoveredAt,
    discoveredByOutlet,
    publishedByOutlet,
    bwwRoundupUrl: [...roundups][0] || null,
    liveFirstSeen,
  };
}

/** BRO-8905: a ledger/log import must not wipe what an earlier shadow import recorded (startedAt, site-live rows). */
function mergeLaneShadow(prev, next) {
  if (!prev) return next;
  const minBy = (a = {}, b = {}) => { const o = { ...a }; for (const [k, v] of Object.entries(b)) if (!o[k] || toMs(v) < toMs(o[k])) o[k] = v; return o; };
  const firsts = [prev.firstDiscoveredAt, next.firstDiscoveredAt].filter(Boolean).sort();
  return {
    ...prev, ...next,
    startedAt: prev.startedAt || next.startedAt, pollFailures: prev.pollFailures != null ? prev.pollFailures : next.pollFailures,
    liveFirstSeen: (prev.liveFirstSeen && prev.liveFirstSeen.length) ? prev.liveFirstSeen : next.liveFirstSeen,
    firstDiscoveredAt: firsts[0] || null,
    discoveredByOutlet: minBy(prev.discoveredByOutlet, next.discoveredByOutlet),
    publishedByOutlet: minBy(prev.publishedByOutlet, next.publishedByOutlet),
    bwwRoundupUrl: next.bwwRoundupUrl || prev.bwwRoundupUrl || null,
  };
}

/**
 * BRO-8905: the published copy carries only the calendar day (publish.js toCalendarDay), so a lane-published night had
 * no clock-time publish for the grader and fell back to the assumed embargo. The lane ledger keeps each outlet page's own
 * publish instant (meta.publishedAt); fold those onto the matching reviews as 'exact'. Independence (the graded system
 * must not move its own start line): only the OUTLET's timestamp is used, never a lane discovery time; an instant is
 * ignored unless it lies within a day of the date the site itself shows for that review; and it never replaces an
 * exact time the site already had. Returns how many reviews were upgraded.
 */
function stampLanePublishInstants(rec) {
  const ls = rec && rec.laneShadow;
  const by = ls && ls.publishedByOutlet;
  if (!by || !Array.isArray(rec.perReview)) return 0;
  let n = 0;
  for (const p of rec.perReview) {
    if (p.publishPrecision === 'exact') continue;
    const oid = outletIdOf(p.outlet);
    const at = oid && by[oid];
    const atMs = toMs(at);
    const dayMs = p.publishAt ? toMs(String(p.publishAt).slice(0, 10)) : null;
    if (atMs == null || dayMs == null || atMs < dayMs - 12 * HOUR || atMs > dayMs + 34 * HOUR) continue; // the site's own day, market-local evening included
    p.publishAt = new Date(atMs).toISOString();
    p.publishPrecision = 'exact';
    p.publishSource = 'lane-ledger-outlet-page';
    n++;
  }
  if (n) rec.firstOutletPublishAt = firstOutletPublish(rec);
  return n;
}

/**
 * BRO-6652: who published the night. The regular pipeline unless the lane alone published: the old path
 * stood down for this show (lane-only-markets.js oldPathStandsDown) at a capture. Sticky: one stand-down
 * seen makes the night a lane night. A record without the stamp (older, or the stamp could not run) is
 * 'regular', which is what every night before the lane-only cutover was.
 */
function publishPath(rec) {
  const p = rec && rec.publishedBy && rec.publishedBy.path;
  return p === 'lane' || p === 'unknown' ? p : 'regular';
}

// A lane-only answer that proves the old path published: the market is not lane-only, the lane stood down,
// or (inside the night, so not the end capture, which always falls outside the lane's +6h window) the lane
// held no lease. Every other "keep the old path" answer is an unread input or out of window: unknown.
function provesRegular(c) {
  if (c.standDown !== false) return false;
  const r = String(c.reason || '');
  if (/^market not lane-only$|^lane .* stood down \(exit 3\)$|^LANE_STANDDOWN covers the show$/.test(r)) return true;
  return r === 'no live lane lease' && c.label !== 'end';
}

/**
 * Merge one lane-only decision into rec.publishedBy. `decision` is oldPathStandsDown output, or null when
 * it could not be read (then the stamp records the error and keeps any earlier lane answer).
 */
function stampPublishedBy(rec, decision, { checkedAt, label = null, error = null } = {}) {
  const check = {
    at: checkedAt, label, standDown: decision ? !!decision.standDown : null,
    reason: decision ? decision.reason : (error || 'decision unavailable'),
    ...(decision && decision.holder ? { holder: decision.holder } : {}),
  };
  const checks = [...((rec.publishedBy && rec.publishedBy.checks) || []), check];
  const lane = checks.find((c) => c.standDown === true);
  rec.publishedBy = {
    path: lane ? 'lane' : checks.some(provesRegular) ? 'regular' : 'unknown',
    method: 'lane-only-decision',
    ...(lane ? { holder: lane.holder || null, stoodDownSeenAt: lane.at } : {}),
    checks,
  };
  return rec.publishedBy;
}

/**
 * BRO-6652: log a hand fix made during the night (an ingest, a rescore, a manual deploy). A night with any
 * entry never counts as passed on its own. Same outlet, time and kind = one entry.
 */
function addManualAction(rec, { at, outletId = null, outlet = null, kind = 'hand-fix', source = null }) {
  if (toMs(at) == null) throw new Error('manual action: --at must be an ISO time');
  if (!source) throw new Error('manual action: --source must name the card or comment');
  if (!Array.isArray(rec.manualActions)) rec.manualActions = [];
  const dup = rec.manualActions.find((m) => toMs(m.at) === toMs(at) && (m.outletId || null) === (outletId || null) && m.kind === kind);
  if (dup) return { entry: dup, added: false };
  const entry = { at: new Date(toMs(at)).toISOString(), outletId, outlet, kind, source };
  rec.manualActions.push(entry);
  rec.manualActions.sort((a, b) => toMs(a.at) - toMs(b.at));
  return { entry, added: true };
}

/** Hand fixes inside the night window ([embargo - nightStartH, embargo + 6h]). Undefined = never stamped. */
function nightManualActions(rec, g = DEFAULT_GATES) {
  if (!rec || !Array.isArray(rec.manualActions)) return undefined;
  const embMs = toMs(rec.embargoAt);
  if (embMs == null) return rec.manualActions;
  return rec.manualActions.filter((m) => toMs(m.at) >= embMs - g.nightStartH * HOUR && toMs(m.at) <= embMs + 6 * HOUR);
}

/**
 * Census coverage AS OF a past moment, from the record's own per-review live series (plus the
 * lane shadow's site-live times). Lets a census fetched later (the roundup was not archived at +2h)
 * still answer "how much was live at +2h". The later census can only add outlets, so this is a
 * conservative (lower) coverage; outlets the lane first found after asOf are listed (discoveredAfter).
 */
function coverageAt(rec, census, asOfMs, { fetchedAt = null, excluded = [], deferLateSeen = false } = {}) {
  const { censusVerdict } = require('./review-census');
  census = filterCensus(census, excluded);
  const asOf = new Date(asOfMs).toISOString();
  const liveSet = new Set();
  const droppedNow = new Set(); // probe-observed drops still open at asOf override any earlier sighting
  for (const p of rec.perReview) {
    const ms = toMs(p.firstLiveAt);
    if (ms == null || ms > asOfMs) continue;
    const oid = outletIdOf(p.outlet);
    const gone = rec.dropped.find((d) => d.key === p.key && toMs(d.droppedAt) <= asOfMs && (!d.restoredAt || toMs(d.restoredAt) > asOfMs) && !isRelabelAsOf(rec, d, asOfMs));
    if (gone) { if (oid) droppedNow.add(oid); continue; }
    if (oid) liveSet.add(oid);
  }
  // The shadow's site-live times (finer polls) count unless the probe saw that outlet dropped by asOf.
  const ls = rec.laneShadow;
  if (ls && Array.isArray(ls.liveFirstSeen)) {
    for (const r of ls.liveFirstSeen) {
      const oid = outletIdOf(r.outlet);
      if (oid && !droppedNow.has(oid) && toMs(r.at) != null && toMs(r.at) <= asOfMs) liveSet.add(oid);
    }
  }
  // Every census outlet stays in the denominator: a lane discovery after asOf bounds the publish time
  // from above only, so it cannot prove the review was not out yet. Listed for the reader, never excluded.
  let scoped = census;
  let deferredLate = [];
  // Re-judging +2h against a later census (BRO-6079): a listing whose only night file was first seen (or
  // published, by a timed publishDate) after asOf is graded by the 30-min rule of same-night-completeness,
  // not held to the +2h bar. An outlet with no file, or a file seen by asOf, stays in the denominator.
  if (deferLateSeen && census && Array.isArray(census.entries) && rec.fileState && Array.isArray(rec.fileState.files)) {
    const embMs = toMs(rec.embargoAt);
    const winStart = embMs == null ? null : embMs - DEFAULT_GATES.nightStartH * HOUR;
    const earliest = new Map();
    for (const f of rec.fileState.files) {
      if (!f.includable || !f.outletId) continue;
      const seen = toMs(f.firstSeenAt);
      if (seen == null || (winStart != null && seen < winStart)) continue;
      const pub = typeof f.publishDate === 'string' && f.publishDate.includes('T') ? toMs(f.publishDate) : null;
      const t = pub != null ? Math.min(seen, pub) : seen;
      if (!earliest.has(f.outletId) || t < earliest.get(f.outletId)) earliest.set(f.outletId, t);
    }
    // Only within the same-night window: sameNightCheck grades nothing first seen after it, so a deferral
    // past it would leave the review graded by neither rule.
    const lateEnd = embMs == null ? asOfMs : embMs + DEFAULT_GATES.sameNightEndH * HOUR;
    const isDeferred = (e) => !liveSet.has(e.outletId) && earliest.has(e.outletId) && earliest.get(e.outletId) > asOfMs && earliest.get(e.outletId) <= lateEnd;
    deferredLate = census.entries.filter(isDeferred).map((e) => e.outletId);
    const entries = census.entries.filter((e) => !isDeferred(e));
    scoped = { ...census, entries, count: entries.length };
  }
  const notYetPublished = [];
  const discoveredAfter = [];
  const disc = ls && ls.discoveredByOutlet;
  if (census && Array.isArray(census.entries) && disc) {
    for (const e of census.entries) {
      const d = disc[e.outletId];
      if (d && toMs(d) > asOfMs && !liveSet.has(e.outletId)) discoveredAfter.push(e.outletId);
    }
  }
  const ref = referenceFrom({ census: scoped, verdict: censusVerdict(scoped, liveSet), liveCount: liveSet.size, fetchedAt });
  return { ...ref, asOf, method: 'timeline', notYetPublished, discoveredAfter, ...(deferredLate.length ? { deferredToLateRule: deferredLate } : {}), ...(excluded.length ? { excluded } : {}) };
}

/**
 * Drop census entries the rebuild correctly keeps off the site (wrongProduction, wrongShow, non-review,
 * roundup, rejected, or a syndicated copy of a live primary; see press-night-review-state.censusExclusions).
 * They are not "missing": counting them made a correct night read 14/16 (BRO-6070).
 */
function filterCensus(census, excluded) {
  if (!census || !Array.isArray(census.entries) || !excluded || !excluded.length) return census;
  const drop = new Set(excluded.map((x) => x.outletId));
  const entries = census.entries.filter((e) => !drop.has(e.outletId));
  return { ...census, entries, count: entries.length };
}

const { foldDiacritics } = require('./title-match');
const critKey = (c) => foldDiacritics(String(c || '')).toLowerCase().replace(/[^a-z]/g, ''); // fold first: 'Zoë' must not shred to 'zo'

/**
 * Earliest site-live time of the night's reviews, keyed by outlet|critic (byCritic) and by outlet (byOutlet,
 * which also folds in the lane shadow's finer polls). Preview-period rows are skipped: a review live weeks
 * before the embargo is not proof that another critic's night review is live (BRO-6070 review).
 */
function outletLiveMs(rec, graceDays = 0) {
  const byCritic = new Map();
  const byOutlet = new Map();
  const min = (m, k, ms) => { if (!m.has(k) || ms < m.get(k)) m.set(k, ms); };
  for (const p of rec.perReview) {
    if (!isNightReview(p, rec.night, graceDays)) continue;
    const oid = outletIdOf(p.outlet); const ms = toMs(p.firstLiveAt);
    if (!oid || ms == null) continue;
    min(byCritic, `${oid}|${critKey(p.critic)}`, ms);
    // A grace-window row (dated before the night) may vouch for the outlet only when it names no critic: a named
    // critic's earlier piece must not vouch for a different critic's file (BRO-7892 review).
    const ck = critKey(p.critic);
    if (isNightReview(p, rec.night) || !ck || ck === 'unknown') min(byOutlet, oid, ms);
  }
  const ls = rec.laneShadow;
  if (ls && Array.isArray(ls.liveFirstSeen)) {
    for (const r of ls.liveFirstSeen) {
      if (r.baseline) continue;
      const oid = outletIdOf(r.outlet); const ms = toMs(r.at);
      if (oid && ms != null) min(byOutlet, oid, ms);
    }
  }
  return { byCritic, byOutlet };
}

const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16) + 'Z';

/**
 * same-night-completeness (BRO-6070): "all reviews added the night a show opens".
 *  (a) at embargo +2h every includable listing (census, exclusions applied) and every includable review file
 *      first seen by +2h is live;
 *  (b) an includable file first seen later that night (until embargo +sameNightEndH) is live within
 *      lateLiveWithinMin of first seen.
 * Needs rec.fileState (the review-text snapshot taken at capture). Without it the gate is unknown.
 * items (BRO-6645, once the snapshot is readable): one row per review the night is held to, for the morning
 * email's plain-English line: {outletId, outlet, critic, seenAt, liveAt, status: ontime|late|missing|pending}.
 * A census outlet with no review file of the night gets one outlet-level row (critic null).
 * @returns {{status:string, detail:string, items?:Array}}
 */
function sameNightCheck(rec, g) {
  const embMs = toMs(rec.embargoAt);
  const fsnap = rec.fileState;
  if (embMs == null) return { status: 'unknown', detail: 'no embargo time' };
  if (!fsnap || !Array.isArray(fsnap.files)) return { status: 'unknown', detail: 'no review-file snapshot in the record (private review texts were not available at capture), so late or missing reviews cannot be named' };
  const strict = outletLiveMs(rec);
  const near = outletLiveMs(rec, NEAR_PRIOR_GRACE_DAYS);
  const t2 = embMs + 2 * HOUR;
  const nearPrior = (f) => !!(f.publishDate && rec.night && String(f.publishDate).slice(0, 10) < rec.night
    && String(f.publishDate).slice(0, 10) >= shiftDay(rec.night, -NEAR_PRIOR_GRACE_DAYS));
  // BRO-8308: a review file published inside a declared earlier run (a 2024 Time Out page first picked up on the
  // 2026 night of a return engagement) is that run's review, not one owed tonight. The date alone never excuses
  // a file dated on or after the night.
  // Strict window (no post-close grace), shared with the census side: press-night-review-state.isPriorRunFile.
  const { isPriorRunFile } = require('./press-night-review-state');
  const inPriorRun = (f) => isPriorRunFile(f, rec.night, rec.priorRuns);
  const nightFiles = fsnap.files.filter((f) => f.includable && f.outletId && !inPriorRun(f) && toMs(f.firstSeenAt) != null
    && toMs(f.firstSeenAt) >= embMs - g.nightStartH * HOUR && toMs(f.firstSeenAt) <= embMs + g.sameNightEndH * HOUR);
  const perOutletFiles = new Map();
  for (const f of nightFiles) perOutletFiles.set(f.outletId, (perOutletFiles.get(f.outletId) || 0) + 1);
  // Live time of this file's review. By critic when the file names one. The outlet-level time (which includes
  // the lane shadow) stands in only when the outlet has a single night file, so it cannot vouch for a second critic.
  const liveOf = (f) => {
    const { byCritic, byOutlet } = nearPrior(f) ? near : strict;
    const ck = critKey(f.critic);
    const c = ck && ck !== 'unknown' ? byCritic.get(`${f.outletId}|${ck}`) : undefined;
    const o = (!ck || ck === 'unknown' || perOutletFiles.get(f.outletId) === 1) ? byOutlet.get(f.outletId) : undefined;
    return c != null && o != null ? Math.min(c, o) : (c != null ? c : o);
  };
  const winStart = embMs - g.nightStartH * HOUR;
  const winEnd = embMs + g.sameNightEndH * HOUR;
  const lastOk = toMs(rec.probe && rec.probe.lastOkSampleAt);
  const missA = new Map(); // outlet -> reason
  const missB = new Map();
  const unknownB = [];
  const items = [];
  const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
  const item = (f, seen, liveAt, status) => items.push({ outletId: f.outletId, outlet: f.outlet || null, critic: f.critic || null, seenAt: iso(seen), liveAt: iso(liveAt), status, ...(f.scoredAt ? { scoredAt: f.scoredAt } : {}) });
  const ref2 = rec.reference && rec.reference['2h'];
  const censusKnown = !!(ref2 && ref2.coverage != null && ref2.status !== 'no-census-yet');
  if (censusKnown) for (const o of ref2.missing) missA.set(o, 'listed by the aggregators, not live at +2h');
  for (const f of fsnap.files) {
    if (!f.includable || !f.outletId || inPriorRun(f)) continue;
    const seen = toMs(f.firstSeenAt);
    if (seen == null || seen < winStart || seen > winEnd) continue;
    const liveAt = liveOf(f);
    if (seen <= t2) {
      // Held to +2h, but a review first seen a minute before +2h gets the same latency the late branch allows.
      if (liveAt == null || liveAt > Math.max(t2, seen + g.lateLiveWithinMin * MIN)) {
        const when = liveAt == null ? 'never live in the probe window' : `live at ${hhmm(liveAt)}, after +2h`;
        missA.set(f.outletId, `review first seen ${hhmm(seen)}, ${when}`);
        item(f, seen, liveAt, liveAt == null ? 'missing' : 'late');
      } else item(f, seen, liveAt, 'ontime');
    } else if (liveAt == null) {
      if (lastOk != null && lastOk >= seen + g.lateLiveWithinMin * MIN) {
        missB.set(f.outletId, `first seen ${hhmm(seen)}, never live in the probe window`);
        item(f, seen, null, 'missing');
      } else {
        unknownB.push(f.outletId);
        item(f, seen, null, 'pending');
      }
    } else if (liveAt > seen + g.lateLiveWithinMin * MIN) {
      missB.set(f.outletId, `first seen ${hhmm(seen)}, live ${hhmm(liveAt)} (${Math.round((liveAt - seen) / MIN)} min later, bar ${g.lateLiveWithinMin})`);
      item(f, seen, liveAt, 'late');
    } else item(f, seen, liveAt, 'ontime');
  }
  // Census outlets held to +2h with no review file of the night: one outlet-level row.
  for (const o of missA.keys()) {
    if (items.some((x) => x.outletId === o)) continue;
    const named = fsnap.files.find((f) => f.outletId === o && f.outlet) || rec.perReview.find((p) => outletIdOf(p.outlet) === o);
    const liveAt = strict.byOutlet.get(o);
    items.push({ outletId: o, outlet: named ? named.outlet : null, critic: null, seenAt: null, liveAt: iso(liveAt), status: liveAt == null ? 'missing' : 'late' });
  }
  // Night reviews live by +2h that no file row covers (no first-seen time in the snapshot, or seen before the
  // window): on time, and they belong in "N of M live".
  for (const p of rec.perReview) {
    if (!isNightReview(p, rec.night)) continue;
    const o = outletIdOf(p.outlet); const ms = toMs(p.firstLiveAt);
    if (!o || ms == null || ms > t2) continue;
    const ck = critKey(p.critic);
    if (items.some((x) => x.outletId === o && (!x.critic || critKey(x.critic) === ck || ck === 'unknown' || !ck))) continue;
    items.push({ outletId: o, outlet: p.outlet, critic: p.critic || null, seenAt: null, liveAt: iso(ms), status: 'ontime' });
  }
  const staleSnapshot = toMs(fsnap.capturedAt) != null && toMs(fsnap.capturedAt) < winEnd + g.lateLiveWithinMin * MIN;
  const list = (m) => [...m].map(([o, why]) => `${o} (${why})`).join('; ');
  const parts = [];
  if (missA.size) parts.push(`not live at +2h: ${list(missA)}`);
  if (missB.size) parts.push(`late-night reviews not live within ${g.lateLiveWithinMin} min: ${list(missB)}`);
  if (parts.length) return { status: 'fail', detail: parts.join(' | '), items };
  if (staleSnapshot) return { status: 'unknown', detail: `the review-file snapshot was taken ${hhmm(toMs(fsnap.capturedAt))}, before embargo +${g.sameNightEndH}h plus ${g.lateLiveWithinMin} min, so reviews first seen later that night cannot be checked (the late checkout failed, or the capture ran early)`, items };
  if (unknownB.length) return { status: 'unknown', detail: `late-night review(s) not yet live and the probe did not run ${g.lateLiveWithinMin} min past first seen: ${unknownB.join(', ')}`, items };
  if (!censusKnown) return { status: 'unknown', reason: 'no-census', detail: 'review files all live in time, but no census at +2h to check the aggregator listings against', items };
  const excl = ref2.excluded && ref2.excluded.length ? `; excluded from the census: ${ref2.excluded.map((x) => `${x.outletId} (${x.reason})`).join(', ')}` : '';
  return { status: 'pass', detail: `every listed outlet and every includable review file first seen by +${g.sameNightEndH}h was live on time${excl}`, items };
}

/**
 * Build the sampling loop. Resumable: pass an existing record. Stops when `untilMs`
 * is reached. All side effects (fetch, sleep, persistence, clock) are injected.
 */
async function runProbe({ rec, fetchReviews, now = () => Date.now(), sleep, untilMs, intervalMs, onSample = () => {}, maxSamples = Infinity }) {
  let n = 0;
  while (n < maxSamples) {
    const t = now();
    if (t >= untilMs) break;
    let reviews = null;
    try { reviews = await fetchReviews(); } catch (_) { reviews = null; }
    applySample(rec, { at: new Date(now()).toISOString(), reviews });
    n += 1;
    onSample(rec);
    if (n >= maxSamples) break;
    const remaining = untilMs - now();
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, remaining));
  }
  return rec;
}

/**
 * Census coverage at one moment. `verdict` is review-census.censusVerdict output,
 * `census` its input. No census (or none archived yet) is 'no-census-yet', never 100%.
 */
function referenceFrom({ census, verdict, liveCount, fetchedAt }) {
  if (!verdict || verdict.verdict === 'no-census-yet' || !census || !census.count) {
    return { status: 'no-census-yet', source: null, count: 0, covered: null, coverage: null, missing: [], liveCount, fetchedAt };
  }
  const missing = verdict.missing.map((e) => e.outletId);
  const suppressed = verdict.suppressedMissing.map((e) => e.outletId);
  const covered = census.count - missing.length - suppressed.length;
  return {
    status: verdict.verdict,
    source: census.sourcesPresent,
    count: census.count,
    covered,
    coverage: Math.round((covered / census.count) * 1000) / 1000,
    missing,
    suppressedMissing: suppressed,
    liveCount,
    fetchedAt,
  };
}

function gate(name, status, detail, required = true, reason = null) {
  return { name, status, detail, required, ...(reason ? { reason } : {}) };
}

/**
 * Verdict against the plan's gates (doc section 2). Pure.
 *   first-live    first review live within N min of the first outlet publish
 *   coverage-2h   census coverage at embargo +2h >= bar
 *   same-night-completeness  every listed + includable review live by +2h, late-night ones within 30 min, outlets named
 *   stability     no review dropped after going live
 *   coverage-end  coverage when the probe ended (informational, +6h, not +24h)
 * Anything that cannot be established is 'unknown', never 'pass'.
 */
function evaluateCheck(rec, opts = {}) {
  const show = opts.show;
  const night = rec ? rec.night : opts.night;
  const later = pressNightDate(show);
  if (show && night === show.openingDate && later > night && (!rec || rec.showId === (show.id || show.slug))) {
    return { verdict: 'EMBARGO-LATER', gates: [{ name: 'embargo-later', status: 'info', required: false,
      detail: `Reviews are embargoed to ${later}; ${night} was the opening date. Grade the ${later} press-night record instead.` }] };
  }
  // BRO-8878: an exact embargo recorded on the show after the night replaces the market default the probe assumed.
  rec = recordedEmbargoRecord(rec, show);
  // BRO-8905: stamped instants are re-applied to a copy, so a review first seen after the import still gets its exact time.
  if (rec && rec.laneShadow && rec.laneShadow.publishedByOutlet && Object.keys(rec.laneShadow.publishedByOutlet).length) {
    rec = JSON.parse(JSON.stringify(rec));
    stampLanePublishInstants(rec);
  }
  const result = gradeNight(rec, { ...DEFAULT_GATES, ...opts });
  if (rec && rec.embargoSource === 'override-recorded') {
    result.gates.unshift(gate('embargo', 'info', `graded from the embargo recorded on the show (${rec.embargoAt}), not the ${rec.embargoAssumedAt} market default the probe assumed; nothing in the record (lane discovery, live sighting, first-seen or exact publish time) shows a review of the night before it`, false));
  }
  const rel = rec ? observedRelease(rec) : null;
  if (!rel) return result;
  const observed = gradeNight(observedRecord(rec, rel), { ...DEFAULT_GATES, ...opts });
  // BRO-7172: an early lift must not grade against a clock that starts after reviews appeared.
  // Preserve the existing assumed/observed comparison for late releases.
  // BRO-8905: a late release measured from an OUTLET's own publish instant (never the lane's discovery) grades from that
  // instant when the ledger leaves no earlier review unaccounted for (latePublishProven); otherwise the assumed clock stays.
  const useObserved = rel.lateMin < 0 || latePublishProven(rec, rel);
  return { ...(useObserved ? observed : result), release: { ...rel, verdictUses: useObserved ? 'observed' : 'assumed', observed } };
}

/**
 * BRO-10002: card/check completion is distinct from a measured PASS. Once the probe
 * window has elapsed, census-only UNKNOWN gates are terminal UNMEASURABLE. Keep
 * evaluateCheck and every gate honest for measurement/digest callers.
 */
function checkDisposition(rec, opts = {}) {
  const result = evaluateCheck(rec, opts);
  const exitCode = ['PASS', 'EMBARGO-LATER'].includes(result.verdict) ? 0 : 1;
  const unchanged = { ...result, exitCode };
  if (result.verdict !== 'UNKNOWN' || !rec || rec.probe?.incompleteReason) return unchanged;
  const gaps = result.gates.filter(g => g.required && g.status !== 'pass');
  if (!gaps.length || !gaps.every(g => g.status === 'unknown' && g.reason === 'no-census')) return unchanged;
  // A census captured later can still rebuild +2h coverage; it is not irrecoverable.
  if (Object.values(rec.reference || {}).some(r => r && (r.count > 0 || r.coverage != null))) return unchanged;
  const effective = recordedEmbargoRecord(rec, opts.show);
  const embargo = toMs(result.release?.verdictUses === 'observed' ? result.release.observedAt : effective.embargoAt);
  const nowMs = opts.nowMs === undefined ? Date.now() : opts.nowMs;
  const g = { ...DEFAULT_GATES, ...opts };
  const windowH = Math.max(...OFFSET_HOURS, g.sameNightEndH + g.lateLiveWithinMin / 60);
  const endMs = embargo == null ? null : Math.max(embargo + windowH * HOUR, toMs(rec.probe?.endedAt) || 0);
  if (!Number.isFinite(endMs) || !Number.isFinite(nowMs) || nowMs <= endMs) return unchanged;
  return { ...result, verdict: 'UNMEASURABLE', exitCode: 0,
    reason: 'Terminal: the probe window has elapsed and the only required gaps are missing census evidence. Coverage remains UNKNOWN, not PASS.' };
}

// BRO-9662: a lane discovery proves an outlet published the night's review only if it is not (a) found more than
// 30 min before the embargo (an older post, e.g. a 2016 Stage Buddy review of a past run) and (b) from an outlet whose
// every file for this show is excluded (wrongProduction, anticipatory, dateless revival). Fly, You Fools! graded FAIL
// on two such stale discoveries when no critic had written the night up.
function laneDiscoveryIsEvidence(rec, embMs) {
  const ls = rec && rec.laneShadow;
  if (!ls || !ls.firstDiscoveredAt) return false;
  const byOutlet = ls.discoveredByOutlet && typeof ls.discoveredByOutlet === 'object' ? ls.discoveredByOutlet : null;
  if (!byOutlet || !Object.keys(byOutlet).length) return true; // no per-outlet detail: keep the old conservative reading
  const files = (rec.fileState && Array.isArray(rec.fileState.files)) ? rec.fileState.files : [];
  const excludedOnly = (outletId) => {
    const mine = files.filter((f) => f.outletId === outletId);
    return mine.length > 0 && mine.every((f) => f.includable === false);
  };
  return Object.entries(byOutlet).some(([outletId, at]) => {
    const ms = toMs(at);
    if (ms == null) return true;
    if (embMs != null && ms < embMs - 30 * MIN) return false;
    return !excludedOnly(outletId);
  });
}

function gradeNight(rec, g) {
  const gates = [];
  if (!rec) {
    return { verdict: 'UNKNOWN', gates: [gate('record', 'unknown', 'no record for this show and night (probe did not run, or the file is not committed yet)')] };
  }
  const okSamples = rec.probe.samples - rec.probe.failedSamples;
  const embMs = toMs(rec.embargoAt);

  // first-live: the first review OF THE NIGHT (preview-period reviews excluded, BRO-6067)
  const fl = firstNightLive(rec);
  if (okSamples === 0 || embMs == null) {
    gates.push(gate('first-live', 'unknown', 'no successful probe samples'));
  } else if (!fl) {
    const lastMs = toMs(rec.probe.lastOkSampleAt); // failed fetches prove nothing about the site
    const waited = lastMs != null ? Math.round((lastMs - embMs) / MIN) : null;
    // Nothing live is only our failure if some outlet demonstrably published (a census entry, a lane
    // discovery); a night no critic wrote up is not a slow site.
    const refs = Object.values(rec.reference || {});
    // BRO-8308: a census snapshot kept from the night ('2h-live') can list only outlets a later rebuild excluded
    // (Specimen's encore: four reviews of its declared May run). Nothing covered and every listed outlet since
    // excluded is no proof that anyone published a review of this night.
    // Only a rebuilt reference (method 'timeline', judged on today's files) can overrule a snapshot kept from the night.
    const laterExcluded = new Set(refs.flatMap((r) => (r && r.method === 'timeline' && Array.isArray(r.excluded) ? r.excluded.map((e) => e.outletId) : [])));
    const allSinceExcluded = (r) => r.method !== 'timeline' && !r.covered && Array.isArray(r.missing) && r.missing.length === r.count && r.missing.every((o) => laterExcluded.has(o));
    const published = refs.some((r) => r && r.count > 0 && !allSinceExcluded(r)) || laneDiscoveryIsEvidence(rec, embMs);
    if (waited != null && waited > g.firstLiveWithinMin && !published) {
      gates.push(gate('first-live', 'unknown', `no review of the night live ${waited} min after the embargo, and no census or lane discovery shows any outlet published`));
    } else if (waited != null && waited > g.firstLiveWithinMin) {
      gates.push(gate('first-live', 'fail', `no review of the night live ${waited} min after the embargo (bar ${g.firstLiveWithinMin})`));
    } else {
      gates.push(gate('first-live', 'unknown', 'no review of the night live yet and the probe stopped inside the bar'));
    }
  } else {
    const liveMs = toMs(fl.at);
    const liveLowerMs = toMs(fl.lowerAt);
    const afterEmbargo = Math.round((liveMs - embMs) / MIN);
    const pub = rec.firstOutletPublishAt || {};
    const exactPub = pub.precision === 'exact' && toMs(pub.at) != null ? toMs(pub.at) : null;
    // Publish window: an exact time pins it. Otherwise reviews are held to the embargo (lower bound) and the
    // lane shadow's first discovery is an upper bound (nothing is found before it is published).
    const discMs = rec.laneShadow ? toMs(rec.laneShadow.firstDiscoveredAt) : null;
    // An exact time is one outlet's publish, not necessarily the first: the first publish is at most
    // min(exact, first discovery) and, reviews being held, at least min(embargo, exact).
    const discHigh = discMs != null && discMs >= embMs - 30 * MIN ? Math.max(discMs, embMs) : null;
    // A discovery well before the assumed embargo (a market default) means the first publish may be earlier than
    // pubLow, so delayHigh bounds nothing and cannot PASS. A FAIL from delayLow still holds.
    const embargoDoubt = discMs != null && discHigh == null;
    const pubLow = exactPub != null ? Math.min(exactPub, embMs) : embMs;
    const highs = [exactPub, discHigh].filter((x) => x != null);
    const pubHigh = highs.length ? Math.min(...highs) : null;
    const delayHigh = Math.round((liveMs - pubLow) / MIN);
    const delayLow = pubHigh != null ? Math.max(0, Math.round((liveLowerMs - pubHigh) / MIN)) : null;
    const pubWhat = exactPub != null ? 'the first outlet publish' : (pubHigh != null ? 'the first outlet publish (embargo .. first lane discovery)' : 'the embargo');
    const range = delayLow != null && delayLow !== delayHigh ? `${delayLow}-${delayHigh}` : `${delayHigh}`;
    const who = `${fl.outlet || 'a review'} via ${fl.source}`;
    const detail = `first review of the night (${who}) live ${range} min after ${pubWhat}${pubWhat === 'the embargo' ? '' : `; ${afterEmbargo} min after embargo`} (bar ${g.firstLiveWithinMin})`;
    let status;
    // A baseline first-live time is only an upper bound on when it went live: it can clear the bar, never fail it.
    if (!embargoDoubt && delayHigh <= g.firstLiveWithinMin) status = 'pass';
    else if (fl.baseline) status = 'unknown';
    else if (delayLow != null && delayLow > g.firstLiveWithinMin) status = 'fail';
    else status = 'unknown';
    let why = '';
    if (status === 'unknown' && embargoDoubt) why = `; the lane found a review at ${rec.laneShadow.firstDiscoveredAt}, more than 30 min before the assumed embargo, so either the embargo (a market default) is wrong or that was an earlier review, and the delay cannot be measured`;
    else if (status === 'unknown') why = (fl.baseline ? ' (already live at the first sample, so only a bound)' : `; publish time is ${pub.precision || 'unknown'} and no lane discovery bounds it, so the publish-to-live delay cannot be measured`);
    gates.push(gate('first-live', status, detail + why));
  }

  // coverage-2h
  const ref2 = rec.reference && rec.reference['2h'];
  if (!ref2) {
    gates.push(gate('coverage-2h', 'unknown', 'no census captured at embargo +2h', true, 'no-census'));
  } else if ((ref2.asOf || ref2.fetchedAt) && embMs != null && Math.abs(toMs(ref2.asOf || ref2.fetchedAt) - (embMs + 2 * HOUR)) > 30 * MIN) {
    gates.push(gate('coverage-2h', 'unknown', `census coverage is as of ${ref2.asOf || ref2.fetchedAt}, not near embargo +2h`));
  } else if (ref2.status === 'no-census-yet' || ref2.coverage == null) {
    gates.push(gate('coverage-2h', 'unknown', `no census (${ref2.status || 'missing'}), cannot judge coverage`, true,
      ref2.status === 'no-census-yet' ? 'no-census' : null));
  } else {
    gates.push(gate('coverage-2h', ref2.coverage >= g.coverage2h ? 'pass' : 'fail',
      `${ref2.covered}/${ref2.count} census outlets live at +2h = ${ref2.coverage} (bar ${g.coverage2h}; census ${(ref2.source || []).join('+') || '?'}${ref2.method === 'timeline' ? `, fetched ${ref2.fetchedAt}, judged on the live timeline` : ''}${ref2.derivedFrom ? `, re-derived from ${ref2.derivedFrom}` : ''})${ref2.missing.length ? `; missing: ${ref2.missing.join(', ')}` : ''}${ref2.discoveredAfter && ref2.discoveredAfter.length ? `; first found by the lane after +2h: ${ref2.discoveredAfter.join(', ')}` : ''}`));
  }

  // same-night-completeness (BRO-6070)
  const sn = sameNightCheck(rec, g);
  gates.push(gate('same-night-completeness', sn.status, sn.detail, true, sn.reason));

  // stability
  if (okSamples === 0) {
    gates.push(gate('stability', 'unknown', 'no successful probe samples'));
  } else {
    // A drop of a review the rebuild correctly excludes (a syndicated copy that went live first, a wrong-production
    // file) is the exclusion working, not instability (BRO-6070). Only with the file snapshot to prove it.
    const excl = excludedOutletSet(rec);
    const priorRun = new Set((rec.perReview || []).filter((p) => isPriorRunReview(p, rec.night)).map((p) => p.key));
    // The date alone never excuses an outlet that has an includable file: that review is the current production's.
    const includableOutlets = new Set(((rec.fileState && rec.fileState.files) || []).filter((f) => f.includable && f.outletId).map((f) => f.outletId));
    const isExcluded = (d) => excl.has(outletIdOf(d.outlet)) || (priorRun.has(d.key) && !includableOutlets.has(outletIdOf(d.outlet)));
    // BRO-7900: a drop whose review is live now under a relabelled key (same canonical outlet + critic) never
    // left the site. Covers records written before the rename pairing compared canonical outlet ids.
    const open = rec.dropped.filter((d) => !d.restoredAt && !isLiveUnderNewLabel(rec, d));
    const excused = open.filter(isExcluded);
    const stuck = open.filter((d) => !isExcluded(d));
    const flapped = rec.dropped.length - open.length;
    const note = excused.length ? ` (${excused.length} drop(s) of excluded review(s) not counted: ${excused.map((d) => d.outlet).join(', ')})` : '';
    if (stuck.length) gates.push(gate('stability', 'fail', `${stuck.length} review(s) dropped after going live and not restored: ${stuck.map((d) => d.outlet).join(', ')}${note}`));
    else gates.push(gate('stability', 'pass', (flapped ? `${flapped} drop(s), all restored or still live under a corrected byline` : (excused.length ? 'no counted drops' : 'no review dropped after going live')) + note));
  }

  // coverage-end (informational)
  const refEnd = rec.reference && rec.reference.end;
  if (refEnd && refEnd.coverage != null) {
    gates.push(gate('coverage-end', 'info', `${refEnd.covered}/${refEnd.count} census outlets live when the probe ended = ${refEnd.coverage}`, false));
  } else {
    gates.push(gate('coverage-end', 'unknown', 'no census at probe end (the probe stops at +6h; +24h is not measured)', false));
  }

  const required = gates.filter((x) => x.required);
  let verdict = 'PASS';
  if (required.some((x) => x.status === 'fail')) verdict = 'FAIL';
  else if (required.some((x) => x.status !== 'pass')) verdict = 'UNKNOWN';
  return { verdict, gates };
}

/**
 * BRO-6614: the release looked later than the embargo the night was graded against. Only for an embargo
 * that was assumed (the market default; legacy records without embargoSource count as assumed), never an
 * override or an operator's explicit time, and only when the lane shadow was already polling before the
 * assumed embargo (a shadow started late finds reviews late without the release being late). The observed
 * release is the earlier of the lane's first discovery and the first night review seen live. A legacy record
 * from an operator's explicit --embargo-at also counts as assumed (it carries no embargoSource).
 * BRO-7172: a cluster of at least three distinct outlets can also establish an early release on any
 * publishing path. lateMin is signed (negative for early). Explicit embargo times remain protected.
 * Returns {assumedAt, observedAt, lateMin, observedFrom} or null.
 */
function observedRelease(rec) {
  if (!rec || rec.embargoSource === 'override' || rec.embargoSource === 'override-recorded' || rec.embargoSource === 'manual') return null;
  // BRO-6652: on a night the lane published, its first discovery is the thing being graded, so it cannot
  // also set the release. Only an outlet's own clock-time publish date can (first live only lowers it); with
  // none the assumed embargo stands.
  // A night nobody could tell gets the same rule: the lane may have been the one publishing.
  const fromPublish = observedReleaseFromPublish(rec);
  if (publishPath(rec) !== 'regular' || (fromPublish && fromPublish.lateMin < 0)) return fromPublish;
  const ls = rec.laneShadow;
  const embMs = toMs(rec.embargoAt);
  const discMs = ls ? toMs(ls.firstDiscoveredAt) : null;
  const startMs = ls ? toMs(ls.startedAt) : null;
  if (embMs == null || discMs == null || startMs == null || startMs > embMs) return null;
  // A review the probe (or the shadow) saw live before the lane's first discovery was released by then:
  // the lane found it late, the release was not late.
  const live = firstNightLive(rec);
  const liveMs = live ? toMs(live.at) : null;
  const relMs = liveMs != null && liveMs < discMs ? liveMs : discMs;
  if (relMs - embMs <= LATE_RELEASE_MIN * MIN) return null;
  return {
    assumedAt: new Date(embMs).toISOString(), observedAt: new Date(relMs).toISOString(), lateMin: Math.round((relMs - embMs) / MIN),
    observedFrom: relMs === discMs ? 'lane-discovery' : 'first-live',
  };
}

function observedReleaseFromPublish(rec) {
  const embMs = toMs(rec.embargoAt);
  if (embMs == null) return null;
  const { observedEmbargo } = require('./observed-embargo');
  const excluded = excludedOutletSet(rec);
  const cluster = observedEmbargo({
    estimateMs: embMs,
    publishTimes: (rec.perReview || [])
      .filter((p) => p.publishPrecision === 'exact' && isNightReview(p, rec.night))
      .map((p) => ({ outlet: outletIdOf(p.outlet), publishedTime: p.publishAt }))
      .filter((p) => p.outlet && !excluded.has(p.outlet)),
  });
  if (cluster.source === 'observed-cluster' && !cluster.midnightOnly && cluster.atMs < embMs) {
    return {
      assumedAt: new Date(embMs).toISOString(), observedAt: cluster.at, lateMin: cluster.shiftMin,
      observedFrom: 'outlet-publish-cluster', firstPublishedAt: cluster.firstPublishedAt,
    };
  }
  // Late releases retain the single-outlet evidence, first-live cap and 30-minute threshold.
  const pub = firstOutletPublish(rec);
  const pubMs = pub.precision === 'exact' ? toMs(pub.at) : null;
  if (embMs == null || pubMs == null) return null;
  const live = firstNightLive(rec);
  const liveMs = live ? toMs(live.at) : null;
  const relMs = liveMs != null && liveMs < pubMs ? liveMs : pubMs;
  if (relMs - embMs <= LATE_RELEASE_MIN * MIN) return null;
  return {
    assumedAt: new Date(embMs).toISOString(), observedAt: new Date(relMs).toISOString(), lateMin: Math.round((relMs - embMs) / MIN),
    observedFrom: relMs === pubMs ? 'outlet-publish' : 'first-live',
  };
}

/**
 * BRO-8905: may a LATE release (reviews published after the assumed embargo) start the clock? Only when the start is an
 * outlet's own exact publish instant on a lane-published night whose ledger accounts for every discovery: a review the
 * lane found before that instant with no exact publish time of its own could have published earlier, so the start would be
 * a guess. Unproven stays on the assumed clock, never a PASS from missing evidence.
 */
function latePublishProven(rec, rel) {
  if (!rel || rel.observedFrom !== 'outlet-publish' || publishPath(rec) !== 'lane') return false;
  const ls = rec.laneShadow;
  const relMs = toMs(rel.observedAt);
  // No ledger evidence at all (empty or missing discoveries) is UNKNOWN, never proof that nothing earlier existed.
  if (!ls || relMs == null || !ls.discoveredByOutlet || Object.keys(ls.discoveredByOutlet).length === 0) return false;
  const nightRows = (rec.perReview || []).filter((p) => isNightReview(p, rec.night));
  const exactRows = new Set(nightRows.filter((p) => p.publishPrecision === 'exact').map((p) => outletIdOf(p.outlet)));
  // Any evidence of an earlier publish blocks the proof: a ledger instant before the start that never reached a review
  // row, a review with no exact time that was live (or found by the lane) before the start.
  for (const [oid, at] of Object.entries(ls.publishedByOutlet || {})) if (toMs(at) < relMs && !exactRows.has(oid)) return false;
  for (const p of nightRows) {
    if (p.publishPrecision === 'exact') continue;
    const live = toMs(p.firstLiveAt);
    if (live != null && live < relMs) return false;
  }
  return Object.entries(ls.discoveredByOutlet).every(([oid, at]) => exactRows.has(oid) || (ls.publishedByOutlet && toMs(ls.publishedByOutlet[oid]) >= relMs) || toMs(at) >= relMs);
}

/**
 * BRO-8878: the probe fixes its embargo when it starts. When nobody had recorded the real press embargo by then, the
 * record holds the market default (Galileo: 10pm assumed, reviews released 11:30pm, so every review was graded 90 min
 * late). An exact reviewEmbargoAt recorded on the show afterwards is the night's real start line: grade against it.
 * Only for an assumed record embargo (market default, or a legacy record with no source), only an exact-time override
 * for this show's press night, and refused when anything in the record shows a review of the night out before it
 * (a lane discovery, a review first seen or live, an outlet's exact publish time): an embargo set after a review was
 * already out would move the start line past our own delay. Returns the record unchanged when it does not apply.
 */
function recordedEmbargoEvidenceMs(rec) {
  const embMs = toMs(rec.embargoAt);
  const winStart = embMs == null ? null : embMs - DEFAULT_GATES.nightStartH * HOUR;
  // Outlets the rebuild excludes (wrong production, syndicated copy) are not reviews of the night and cannot veto.
  const excluded = excludedOutletSet(rec);
  const counts = (outlet) => { const o = outletIdOf(outlet); return !o || !excluded.has(o); };
  const times = [];
  const ls = rec.laneShadow;
  if (ls) {
    times.push(toMs(ls.firstDiscoveredAt));
    for (const [oid, v] of Object.entries(ls.publishedByOutlet || {})) if (!excluded.has(oid)) times.push(toMs(v));
    // A review already live at the first poll was out by then: baseline sightings count as evidence too.
    for (const r of ls.liveFirstSeen || []) if (counts(r.outlet)) times.push(toMs(r.at));
  }
  for (const p of rec.perReview || []) {
    if (!isNightReview(p, rec.night) || !counts(p.outlet)) continue;
    times.push(toMs(p.firstLiveAt));
    if (p.publishPrecision === 'exact') times.push(toMs(p.publishAt));
  }
  for (const f of ((rec.fileState && rec.fileState.files) || [])) {
    if (!f.includable) continue;
    const seen = toMs(f.firstSeenAt);
    if (seen != null && (winStart == null || seen >= winStart)) times.push(seen);
    // The outlet's own clock-time publish date, as coverageAt reads it.
    const pub = typeof f.publishDate === 'string' && f.publishDate.includes('T') ? toMs(f.publishDate) : null;
    if (pub != null && (winStart == null || pub >= winStart)) times.push(pub);
  }
  const ok = times.filter((t) => t != null);
  return ok.length ? Math.min(...ok) : null;
}

function recordedEmbargoRecord(rec, show) {
  if (!rec || !show || (show.id || show.slug) !== rec.showId) return rec;
  if (rec.embargoSource && rec.embargoSource !== 'market-default') return rec;
  if (pressNightDate(show) !== rec.night) return rec;
  const info = embargoInfo(show);
  if (info.source !== 'override' || info.assumed || !info.at) return rec;
  const atMs = toMs(info.at);
  const recMs = toMs(rec.embargoAt);
  // Later only, within the same evening. An earlier release is the observed-cluster path's job (BRO-7172), and the +2h
  // census reference cannot be moved earlier than the moment it was judged at.
  if (atMs == null || recMs == null || atMs <= recMs || atMs - recMs > 12 * HOUR) return rec;
  // The probe must have watched every required gate on the moved clock: +sameNightEndH plus the late-live allowance.
  const lastOk = toMs(rec.probe && rec.probe.lastOkSampleAt);
  if (lastOk == null || lastOk < atMs + DEFAULT_GATES.sameNightEndH * HOUR + DEFAULT_GATES.lateLiveWithinMin * MIN) return rec;
  // Positive evidence is required: something of the night was seen, and nothing before the recorded embargo.
  const earliest = recordedEmbargoEvidenceMs(rec);
  if (earliest == null || earliest < atMs) return rec;
  const rebased = observedRecord(rec, { observedAt: new Date(atMs).toISOString() });
  return { ...rebased, embargoSource: 'override-recorded', embargoAssumedAt: rec.embargoAt };
}

/** What the observed release time was taken from, for the CLI and audit-note wording. */
function releaseSourceLabel(rel) {
  if (rel.observedFrom === 'outlet-publish-cluster') return 'the outlet publish-time cluster';
  if (rel.observedFrom === 'outlet-publish') return 'the first outlet publish time';
  return rel.observedFrom === 'first-live' ? 'the first night review seen live' : 'the first lane discovery';
}

/**
 * The record re-based on the observed release: embargoAt moves, and the +2h census reference is the one the
 * capture computed for that time (reference['2h-observed']), or for a record captured before BRO-6614 one
 * re-derived from the assumed +2h census (observedCoverage2h). Census exclusions stay as computed for the
 * assumed embargo.
 */
function observedRecord(rec, rel) {
  const obsMs = toMs(rel.observedAt);
  const reference = { ...(rec.reference || {}) };
  const stored = reference['2h-observed'];
  const ref2 = stored && toMs(stored.asOf) === obsMs + 2 * HOUR ? stored : observedCoverage2h(rec, obsMs);
  delete reference['2h-observed'];
  // An assumed +2h with no census (no-census-yet) stays, so the gate says why; otherwise one that cannot be
  // re-based is dropped and the gate reports the +2h as not captured.
  if (ref2) reference['2h'] = ref2;
  else if (!(reference['2h'] && reference['2h'].coverage == null)) delete reference['2h'];
  const observed = { ...rec, embargoAt: rel.observedAt, embargoSource: 'observed', reference };
  const pub = rec.firstOutletPublishAt;
  // A tier-preferred summary can omit (or postdate) the early cluster's exact evidence.
  // Bound publication by the raw timestamp, never the snapped embargo; keep earlier exact evidence.
  if (rel.observedFrom === 'outlet-publish-cluster' && rel.firstPublishedAt
    && (!pub || pub.precision !== 'exact' || toMs(pub.at) == null || toMs(pub.at) > toMs(rel.firstPublishedAt))) {
    observed.firstOutletPublishAt = { at: rel.firstPublishedAt, precision: 'exact', source: 'outlet-publish-cluster', tierScope: 'any' };
  }
  return observed;
}

/**
 * +2h coverage at the observed release, from the assumed +2h census reference (records captured before
 * reference['2h-observed'] existed). Outlets covered at the assumed +2h stay covered at the later mark
 * unless a drop is open then (null: cannot tell). The rest (missing, deferred to the late rule) are
 * re-judged by coverageAt itself, so the live rules are the same.
 */
function observedCoverage2h(rec, obsMs) {
  const ref2 = rec.reference && rec.reference['2h'];
  if (!ref2 || ref2.coverage == null || !Array.isArray(ref2.missing)) return null;
  const asOfMs = obsMs + 2 * HOUR;
  if (toMs(ref2.asOf || ref2.fetchedAt) == null || toMs(ref2.asOf || ref2.fetchedAt) > asOfMs) return null;
  const openDrop = (rec.dropped || []).some((d) => toMs(d.droppedAt) <= asOfMs && (!d.restoredAt || toMs(d.restoredAt) > asOfMs) && !isRelabelAsOf(rec, d, asOfMs));
  if (openDrop) return null;
  const ids = [...new Set([...ref2.missing, ...(ref2.suppressedMissing || []), ...(ref2.deferredToLateRule || [])])];
  const base = { ...ref2, asOf: new Date(asOfMs).toISOString(), method: 'timeline', derivedFrom: `the +2h census as of ${ref2.asOf || ref2.fetchedAt}` };
  if (!ids.length) return base;
  const census = { hadAnySource: true, sourcesPresent: ref2.source, count: ids.length, entries: ids.map((outletId) => ({ outletId })) };
  const sub = coverageAt({ ...rec, embargoAt: new Date(obsMs).toISOString() }, census, asOfMs, { deferLateSeen: true });
  const count = ref2.covered + sub.count;
  const covered = ref2.covered + (sub.covered || 0);
  return {
    ...base,
    status: sub.missing.length ? 'incomplete' : 'complete',
    count,
    covered,
    coverage: count ? Math.round((covered / count) * 1000) / 1000 : null,
    missing: sub.missing,
    suppressedMissing: [],
    discoveredAfter: sub.discoveredAfter,
    ...(sub.deferredToLateRule ? { deferredToLateRule: sub.deferredToLateRule } : { deferredToLateRule: undefined }),
  };
}

/**
 * BRO-7230: why a record that is being finalized did not get its full +6h probe window, else null.
 * The late job finalizes under always(), so a skipped or failed probe step (a failed checkout, a hung
 * step) used to stamp endedAt and grade clean. The samples say it: the last one ends well short of +6h.
 */
const PROBE_FULL_WINDOW_SLACK_MIN = 20;
function probeIncompleteReason(rec) {
  const p = rec && rec.probe;
  const embargo = Date.parse((rec && rec.embargoAt) || '');
  if (!p || !Number.isFinite(embargo)) return null;
  const last = Date.parse(p.lastSampleAt || '');
  const full = embargo + 6 * 3600000 - PROBE_FULL_WINDOW_SLACK_MIN * 60000;
  if (!Number.isFinite(last)) return 'probe took no samples';
  if (last < full) return `probe stopped at +${((last - embargo) / 3600000).toFixed(1)}h of 6h`;
  return null;
}

module.exports = {
  probeIncompleteReason, PROBE_FULL_WINDOW_SLACK_MIN,
  SCHEMA_VERSION, OFFSET_HOURS, DEFAULT_GATES, EMBARGO_HOUR_LOCAL, PROBE_LEAD_MIN, LATE_RELEASE_MIN,
  defaultEmbargoAt, pressNightDate, marketEmbargoAt, embargoInfo, embargoAssumed, embargoOverrideProblem, embargoOverrideReachWarning, classifyEmbargo,
  observedRelease, releaseSourceLabel, observedRecord, recordedEmbargoRecord, observedCoverage2h, probeDue, probeEmbargo, recordPath, emptyRecord, reviewKey, applySample, firstOutletPublish,
  runProbe, referenceFrom, evaluateCheck, checkDisposition, isNightReview, firstNightLive, laneShadowFrom, mergeLaneShadow, stampLanePublishInstants, latePublishProven, coverageAt,
  filterCensus, sameNightCheck, outletLiveMs,
  publishPath, stampPublishedBy, addManualAction, nightManualActions,
};
