/**
 * BRO-7929: orphaned-production clustering (pure functions).
 *
 * A "wrongProduction orphan" is a review flagged wrongProduction whose publish
 * date is recent and is covered by NO shows.json production of the same title.
 * Such a review is not contamination: the production it reviews was never
 * added to shows.json, so the date guard parks it on an older same-title show
 * (good-night-oscar-2023 holds 21 reviews of the 2025 Barbican run).
 *
 * Used by scripts/cluster-orphan-productions.js (proposals + corpus gate).
 */

const { foldDiacritics } = require('./url-slug');
// The repo's show-id slug rule (apostrophes dropped, & -> and): a proposal must spell an id the way shows.json does,
// or "Who’s Afraid..." proposes who-s-afraid-... beside the existing whos-afraid-... ids.
const { slugify } = require('./deduplication');

const DAY = 864e5;
const COVER_SLACK_DAYS = 45;
const CLUSTER_GAP_DAYS = 120;

function parseDate(d) {
  if (!d) return null;
  const t = Date.parse(String(d).replace(/(\d+)(st|nd|rd|th)/, '$1'));
  return Number.isNaN(t) ? null : t;
}

function normTitle(t) {
  const full = foldDiacritics(t || '').toLowerCase().replace(/\(.*?\)/g, '');
  const key = (s) => s.replace(/^(the|a|an) /, '').replace(/[^a-z0-9]/g, '');
  const stem = key(full.replace(/[:\-–—].*$/, ''));
  // BRO-10035: a stem this short names nothing ("2:22 - A Ghost Story" became "2"), so keep the whole title.
  return stem.length < 3 ? key(full) : stem;
}

/** Review date: URL /YYYY/MM/(DD)/ beats publishDate (matches the original audit). */
function reviewDateMs(j) {
  let t = parseDate(j.publishDate);
  const m = (j.url || '').match(/\/(20\d\d)\/(\d\d)\/(\d\d)?/);
  if (m) t = Date.UTC(+m[1], +m[2] - 1, +(m[3] || 15));
  return t;
}

/** What a scorer-rejected review with no flag says about where it belongs. */
function rejectionNote(j) {
  return !j.wrongProduction && j.rejectionReason === 'wrong_production' ? String(j.rejectionReasoning || '').replace(/tour[ -]de[ -]force|detours?/gi, '') : '';
}

function isCrossMarketNote(j) {
  return /Cross-market|UK or overseas|Edinburgh|fringe|tour/i
    .test((j.wrongProductionReason || j.wrongProductionNote || rejectionNote(j)) + (j.url || ''));
}

/**
 * Is this review kept off its page as another production? Either flagged wrongProduction, or rejected by the scoring
 * ensemble with no flag. The second kind was invisible here (BRO-10035: 192 reviews), so a missing run whose reviews
 * were all rejected that way was never raised.
 */
function heldAsOtherProduction(j) {
  if (j.wrongProduction) return true;
  return j.rejectionReason === 'wrong_production' && require('./review-guards').isRejectedByReasonExclusion(j);
}

/** Index shows by normalized title for coverage lookups. */
function indexShows(shows) {
  const byTitle = new Map();
  for (const s of shows) {
    const k = normTitle(s.title);
    if (!byTitle.has(k)) byTitle.set(k, []);
    byTitle.get(k).push(s);
  }
  return byTitle;
}

function showWindow(s, now) {
  const a = parseDate(s.previewsStartDate || s.openingDate);
  if (!a) return null;
  const b = parseDate(s.closingDate) || now;
  return [a, b];
}

function isCovered(byTitle, titleKey, ms, now) {
  return (byTitle.get(titleKey) || []).some((s) => {
    const w = showWindow(s, now);
    return w && ms >= w[0] - COVER_SLACK_DAYS * DAY && ms <= w[1] + COVER_SLACK_DAYS * DAY;
  });
}

/**
 * Decide whether one review file is an orphan; returns {ms,...} or null.
 * @param {object} j review file JSON
 * @param {object} show the host show
 */
function orphanCandidate(j, show, { byTitle, cutoffMs, now }) {
  if (!j || !heldAsOtherProduction(j) || j.wrongShow || j.duplicateOf) return null;
  const ms = reviewDateMs(j);
  if (!ms || ms < cutoffMs || ms > now) return null;
  if (isCrossMarketNote(j)) return null;
  if (isCovered(byTitle, normTitle(show.title), ms, now)) return null;
  return { ms };
}

/** Canonical URL key for duplicate detection: host sans www, path sans trailing slash, no query/hash. */
function urlKey(u) {
  try {
    const x = new URL(u);
    // Keep identifying query params (?p=123, ?id=9); drop tracking ones (utm_*, srsltid, smid, fbclid, gclid).
    const q = [...x.searchParams].filter(([k]) => !/^(utm_|srsltid$|smid$|fbclid$|gclid$)/i.test(k)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
    return x.hostname.replace(/^www\./, '').toLowerCase() + x.pathname.replace(/\/+$/, '').toLowerCase() + (q ? `?${q}` : '');
  } catch { return String(u || '').toLowerCase(); }
}

/** Two normalized titles name the same show if one is a prefix of the other ("imeverywoman" / "imeverywomanthechakakhanmusical"). */
function titlesCompatible(a, b) { return !!a && !!b && (a.startsWith(b) || b.startsWith(a)); }

/** Market of a review from its outlet registry entry (london region => west-end). */
function reviewMarket(j, outlets) {
  const o = outlets && outlets[j.outletId];
  if (o && (o.region === 'london' || o.region === 'uk')) return 'west-end';
  if (j.theatreRecordUrl || /theatrerecord|londontheatre|whatsonstage|\.co\.uk/i.test(j.url || '')) return 'west-end';
  return 'broadway';
}

/**
 * Group orphans into clusters: same title key + same market, split where the
 * gap between consecutive review dates exceeds CLUSTER_GAP_DAYS.
 * @param {Array<{hostId,title,file,ms,outletId,market}>} orphans
 */
function clusterOrphans(orphans) {
  const groups = new Map();
  for (const o of orphans) {
    const k = `${normTitle(o.title)}|${o.market}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(o);
  }
  const clusters = [];
  for (const [key, list] of groups) {
    list.sort((a, b) => a.ms - b.ms);
    let cur = null;
    for (const o of list) {
      if (!cur || o.ms - cur.lastMs > CLUSTER_GAP_DAYS * DAY) {
        cur = { key, titleKey: key.split('|')[0], market: o.market, firstMs: o.ms, lastMs: o.ms, items: [] };
        clusters.push(cur);
      }
      cur.items.push(o);
      cur.lastMs = o.ms;
    }
  }
  for (const c of clusters) {
    c.count = c.items.length;
    c.title = c.items[0].title;
    c.id = `${c.titleKey}|${c.market}|${new Date(c.firstMs).toISOString().slice(0, 7)}`;
    c.hosts = {};
    c.outlets = new Set();
    for (const o of c.items) {
      c.hosts[o.hostId] = (c.hosts[o.hostId] || 0) + 1;
      c.outlets.add(o.outletId);
    }
  }
  return clusters.sort((a, b) => b.count - a.count);
}

/**
 * Proposed show entry skeleton. openingDate here is a LOWER-BOUND ESTIMATE
 * (earliest review date); validate-show-venue.js + Playbill must confirm
 * before the entry is added (CLAUDE.md 3).
 */
function proposeEntry(c, existingIds) {
  const year = new Date(c.firstMs).getUTCFullYear();
  const suffix = c.market === 'west-end' ? 'west-end' : 'off-broadway';
  // A same-title production already holds this id (a second run in the same year): take the next free -N suffix,
  // the repo's convention (richard-iii-regional-2022-2), so applying the proposal can never overwrite that show.
  const base = `${c.titleKey ? slugify(c.title) : 'unknown'}-${suffix}-${year}`;
  let proposedId = base;
  for (let n = 2; existingIds && existingIds.has(proposedId); n++) proposedId = `${base}-${n}`;
  return {
    proposedId,
    title: c.title,
    market: c.market,
    estimatedOpeningNoLaterThan: new Date(c.firstMs).toISOString().slice(0, 10),
    lastReviewDate: new Date(c.lastMs).toISOString().slice(0, 10),
    reviewCount: c.count,
    hosts: c.hosts,
    needsValidation: 'scripts/validate-show-venue.js + Playbill/venue page',
  };
}

/**
 * BRO-8093 (audit of BRO-7929/7959): the whole orphan scan as one pure function,
 * so the --gate decision is testable on fixtures and on a reverted view of real data.
 * @param {Array<[string,string,object]>} records [hostShowId, fileName, reviewJson]
 * @param {Array<object>} shows shows.json rows
 * @param {object} outlets outlet registry map
 * @param {number} now epoch ms
 * @returns {Array<{hostId,title,file,ms,outletId,market}>}
 */
function findOrphans(records, shows, outlets, now) {
  const ctx = { byTitle: indexShows(shows), cutoffMs: now - 2 * 365 * DAY, now };
  const showById = new Map(shows.map((s) => [s.id, s]));
  // BRO-7959: a flagged copy whose URL is already held UNFLAGGED on another show is a duplicate of a review that is
  // live, not a hidden one. Counting it inflated clusters (Pirates! The Penzance Musical: 16 "hidden" copies, all live).
  const live = new Set();
  const liveFiles = new Map();
  for (const [id, f, j] of records) {
    if (!heldAsOtherProduction(j) && !j.wrongShow && !j.duplicateOf) {
      if (j.url) live.add(urlKey(j.url));
      // same outlet--critic file + date (URL may differ between scrapes); scoped by title so one critic's two shows on a day never collide
      const fk = `${f}|${reviewDateMs(j)}`;
      const sh = showById.get(id);
      if (sh) { if (!liveFiles.has(fk)) liveFiles.set(fk, []); liveFiles.get(fk).push(normTitle(sh.title)); }
    }
  }
  const orphans = [];
  // BRO-7959: one review copied onto several same-title hosts (all flagged) is ONE hidden review. Counting each copy
  // made a single NYT Bat Boy review on three regional hosts a 3-review "missing production" and failed the gate.
  const seenOrphanUrls = new Set();
  for (const [id, f, j] of records) {
    const show = showById.get(id);
    if (!show) continue;
    const c = orphanCandidate(j, show, ctx);
    if (!c) continue;
    if ((j.url && live.has(urlKey(j.url))) || (liveFiles.get(`${f}|${c.ms}`) || []).some((t) => titlesCompatible(t, normTitle(show.title)))) continue; // duplicate of a live review
    const market = reviewMarket(j, outlets);
    // Scoped by title+market: the same URL on a different-title host (a roundup) is a different production's orphan.
    // Records with no URL cannot be matched and still count once per copy.
    if (j.url) { const k = `${normTitle(show.title)}|${market}|${urlKey(j.url)}`; if (seenOrphanUrls.has(k)) continue; seenOrphanUrls.add(k); }
    orphans.push({ hostId: id, title: show.title, file: f, ms: c.ms, outletId: j.outletId, market });
  }
  return orphans;
}

// BRO-10035: the all-years pass. findOrphans above looks back 2 years and skips every "Cross-market" note, and the
// ratchet baseline froze what it already knew, so a 2013 London run whose reviews sat on a 2016 Broadway page was
// never raised: a director had to write in (Tango After Dark). This pass reads every year and reports, it never drafts.
const EARLIER_RUN_MIN_OUTLETS = 4;
// The London catalogue starts with the 2010-11 season; earlier London runs are out of scope, not missing.
const LONDON_HISTORY_FROM = Date.UTC(2010, 5, 1);
const VERDICT_SLACK_DAYS = 60;
const NEW_YORK = new Set(['broadway', 'off-broadway']);

/** A note or address naming a tour, a fringe or Edinburgh: not a run that gets its own page here. */
function isTourOrFringeNote(j) {
  return /edinburgh|fringe|\btour(?:s|ing)?\b/i.test([j.wrongProductionReason, j.wrongProductionNote, rejectionNote(j), j.url].filter(Boolean).join(' '));
}

/** Reviews of an earlier run that no page covers, any year. Same dedupe rules as findOrphans. */
function findEarlierRunOrphans(records, shows, outlets, now) {
  const { isWithinPriorRun, isWithinTourLeg } = require('./wrong-production-autoclear');
  const byTitle = indexShows(shows);
  const showById = new Map(shows.map((s) => [s.id, s]));
  const live = new Set();
  for (const [, , j] of records) if (j.url && !heldAsOtherProduction(j) && !j.wrongShow && !j.duplicateOf) live.add(urlKey(j.url));
  const seen = new Set();
  const out = [];
  for (const [id, f, j] of records) {
    const show = showById.get(id);
    if (!show || !heldAsOtherProduction(j) || j.wrongShow || j.duplicateOf || isTourOrFringeNote(j)) continue;
    const ms = reviewDateMs(j);
    if (!ms || ms > now) continue;
    const titleKey = normTitle(show.title);
    const market = reviewMarket(j, outlets);
    if (market === 'west-end' && ms < LONDON_HISTORY_FROM) continue;
    // A New York run at the same time does not cover a London one (four London outlets do not fly over together).
    // The other way round it does: US outlets reviewing a London run are filed under "broadway" here.
    const sameTitle = (byTitle.get(titleKey) || []).filter((s) => market !== 'west-end' || !NEW_YORK.has(s.category));
    if (isCovered(new Map([[titleKey, sameTitle]]), titleKey, ms, now)) continue;
    // A declared earlier run that shares its reviews with the page covers them; inheritReviews:false does not.
    const day = new Date(ms).toISOString().slice(0, 10);
    if ((byTitle.get(titleKey) || []).some((s) => isWithinPriorRun(day, s.priorRuns) || isWithinTourLeg(day, s.tourLegs))) continue;
    if (j.url && live.has(urlKey(j.url))) continue;
    const k = `${titleKey}|${market}|${j.url ? urlKey(j.url) : `${f}|${ms}`}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ hostId: id, title: show.title, file: f, ms, outletId: j.outletId, market });
  }
  return out;
}

/** The recorded verdict (data/audit/earlier-run-verdicts.json) for this cluster: same title and market, dates overlapping. */
function verdictFor(c, verdicts) {
  const slack = VERDICT_SLACK_DAYS * DAY;
  return (verdicts || []).find((v) => v.key === c.key && c.firstMs >= parseDate(v.from) - slack && c.lastMs <= parseDate(v.to) + slack) || null;
}

/** Rows of data/audit/earlier-run-verdicts.json that could not settle anything (typo in the key, date or fields). */
function verdictProblems(verdicts) {
  if (!Array.isArray(verdicts)) return ['no verdicts list'];
  return verdicts.filter((v) => !(/^[a-z0-9]+\|(broadway|west-end)$/.test(v.key || '') && Date.parse(v.from) <= Date.parse(v.to) && v.verdict && v.reason))
    .map((v) => `bad verdict row: ${JSON.stringify(v).slice(0, 160)}`);
}

/** Clusters of 4+ outlets with no page and no recorded verdict: each is an earlier run someone has to settle. */
function unsettledEarlierRuns(orphans, verdicts) {
  return clusterOrphans(orphans).filter((c) => c.outlets.size >= EARLIER_RUN_MIN_OUTLETS && !verdictFor(c, verdicts));
}

/** title|market -> review total over clusters with count >= min (gate keys; stable as the 2-year cutoff rolls). */
function gateKeyTotals(clusters, min) {
  const t = {};
  for (const c of clusters) if (c.count >= min) t[c.key] = (t[c.key] || 0) + c.count;
  return t;
}

/** Keys that are new or grown vs the ratchet baseline: each one is a production missing from shows.json. */
function gateFailures(keyTotals, baseline) {
  return Object.entries(keyTotals).filter(([k, n]) => baseline[k] === undefined || n > baseline[k]).map(([k, n]) => ({ key: k, count: n, baseline: baseline[k] }));
}

/**
 * Reverted view of a rehome (red-then-green on real data): drop the spec'd shows that the
 * rehome ADDED and put every file it moved (reroutedFrom set, sitting in a spec'd show dir)
 * back on its old host, flagged wrongProduction again. Pure: inputs are not mutated.
 * @param {Set<string>} addedIds shows the fix added (removed from the view)
 * @param {Set<string>} rehomeTargets show dirs files were moved into (may include pre-existing shows)
 */
function revertRehome(records, shows, addedIds, rehomeTargets) {
  const byId = new Map(shows.map((s) => [s.id, s]));
  const outShows = shows.filter((s) => !addedIds.has(s.id));
  const missingHosts = [];
  const outRecords = records.map(([id, f, j]) => {
    if (!rehomeTargets.has(id) || !j.reroutedFrom || j.reroutedFrom === id) return [id, f, j];
    const host = byId.get(j.reroutedFrom);
    const target = byId.get(id);
    // Only same-title moves are orphan rehomes; other reroutes (cross-market backlog) stay put.
    if (host && target && !titlesCompatible(normTitle(host.title), normTitle(target.title))) return [id, f, j];
    if (!host) missingHosts.push(`${id}/${f} -> ${j.reroutedFrom}`);
    return [j.reroutedFrom, f, { ...j, wrongProduction: true }];
  });
  return { records: outRecords, shows: outShows, missingHosts };
}

module.exports = {
  heldAsOtherProduction,
  findEarlierRunOrphans, unsettledEarlierRuns, verdictFor, verdictProblems, isTourOrFringeNote, EARLIER_RUN_MIN_OUTLETS,
  findOrphans, gateKeyTotals, gateFailures, revertRehome,
  urlKey, titlesCompatible,
  DAY, COVER_SLACK_DAYS, CLUSTER_GAP_DAYS,
  parseDate, normTitle, reviewDateMs, isCrossMarketNote, indexShows, isCovered,
  orphanCandidate, reviewMarket, clusterOrphans, proposeEntry,
};
