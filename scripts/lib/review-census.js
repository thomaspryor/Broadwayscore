'use strict';

/**
 * review-census.js — build the canonical "who reviewed this show" list by unioning
 * the West End aggregator roundups, which list every critic. This is the TARGET
 * for the completeness audit (audit-opening-night-coverage.js): the broad SERP
 * discovery is the ingestion ENGINE; the census tells us what "all" is so the
 * audit can be honest about gaps and never depend on a single slow aggregator.
 *
 * MULTI-SOURCE by design (operator: "can't rely on one slow aggregator"):
 *   - theatre.reviews   (best-structured; extractReviews)
 *   - London Box Office (extractReviewsFromLBO)
 *   - The Stage roundups (lib/thestage-extract — pure cheerio, no playwright)
 *   - WestEndTheatre    (archives are pre-extracted JSON already in census shape)
 *
 * ARCHIVE-FIRST: reads data/aggregator-archive/{source}/{showId}.{ext} if present
 * (cheap, no network) — ext is per-source (.html for HTML roundups, .json for the
 * pre-extracted WestEndTheatre archive); the workflow refreshes archives by running
 * the existing roundup scrapers. A show with NO archived roundup yields hadAnySource=false →
 * the audit must read this as `no-census-yet`, NEVER `complete` (the vacuous-truth
 * trap: empty census ∧ "all present" = falsely green exactly when coverage is
 * worst — Sinatra/Much Ado/Misanthrope, June 2026).
 *
 * Pure union + verdict helpers are exported for unit testing without archives.
 */
const fs = require('fs');
const path = require('path');
const { normalizeOutlet, resolveOutletFromUrl, isJunkOutlet } = require('./review-normalization');
const { verifyAggregatorUrl } = require('./show-match-verifier');
const { parseArticleBodyReviews } = require('./bww-roundup-parser');
const { standingOutletsSource } = require('./standing-outlets');
const { classifyCell, CELL_REASON } = require('./t1-ledger');

// Pull the canonical/og URL out of an archived roundup page so verifyAggregatorUrl
// can score the slug. Falls back to '' (it then relies on the page <title> + venue).
function archiveCanonicalUrl(html) {
  const m = /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i.exec(html || '')
    || /<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i.exec(html || '');
  return m ? m[1] : '';
}

const ROOT = path.join(__dirname, '..', '..');
const ARCHIVE = path.join(ROOT, 'data', 'aggregator-archive');

// Replacing a ledger without its source repository silently deletes real gaps.
// An individual show can have no archive, but the repository itself must exist.
function requireArchiveDirectory(archiveDir = ARCHIVE, sources) {
  const dirs = sources ? sources.filter(s => !s.pseudo).map(s => s.dir) : [
    'bww-roundups', 'dtli', 'playbill-verdict', 'show-score',
    'theatre-reviews', 'lbo-roundups', 'thestage-roundups', 'westendtheatre',
  ];
  try {
    const root = fs.statSync(archiveDir);
    if (root.isDirectory() && dirs.every(dir => {
      if (!dir) return false;
      const source = fs.statSync(path.join(archiveDir, dir));
      return source.isDirectory();
    })) return;
  } catch (_) { /* report a single actionable error below */ }
  throw new Error(`Aggregator archive directory unavailable: ${archiveDir}`);
}

// Outlets a WE roundup may list but that we can NEVER full-text-collect from a CI
// runner (datacenter-IP blocks defeat cookies — see memory/feedback_wsj_newyorker_ci_ip_block).
// Without this, such an outlet sits in `missing` forever → the show is `incomplete`
// forever → a FULL gather re-fires every run. Passed as the default `suppressed`
// set so these stay VISIBLE (block `complete`) but do NOT drive re-dispatch.
// Recoverable paywalls (Times/FT/Telegraph — collectable via cookies/Browserbase)
// are deliberately NOT here; we want to keep trying them.
const CI_UNFETCHABLE_OUTLETS = new Set(['wsj', 'newyorker']);

// Parse a WestEndTheatre archive. Two shapes ship in the wild (~48 vs ~27 of 79):
//   { reviews:[{outlet,outletId,critic,stars,url,...}] }  — rich, already census shape
//   { ratings:[{outlet,stars,critic?,reviewUrl?}] }       — star-table only, no outletId/url
// We MUST read both: reading only `reviews` silently drops a third of WET archives
// to zero — the exact silent-gate trap the census exists to prevent. Kept here (not
// a scraper) because the WET scraper requires a rendered-page browser path we don't
// want in the audit; the archive is the stable contract.
//
// outletId is ALWAYS re-derived from the outlet NAME via normalizeOutlet, never
// trusted from the archive's baked `outletId`. Unlike the live extractors
// (theatre.reviews / The Stage) which normalize at census time, WET archives are
// pre-extracted and frozen on disk — their baked ids reflect an OLD normalizeOutlet
// (e.g. Daily Express→"the-express", The Sunday Times→"the-sun") and no longer
// reconcile with reviews.json's current ids ("express-uk"/"times-uk"). Trusting them
// split the same outlet into two census entries → a present, scored outlet read as
// `missing` → false-incomplete → needless re-dispatch (caught running the real audit
// on hercules-west-end-2025; 18/441 rows were stale). Re-normalizing makes WET behave
// like the live sources. See [[feedback_includability_predicates_must_be_canonical]].
function normalizeWetRow(r) {
  return { ...r, outletId: r.outlet ? normalizeOutlet(r.outlet) : r.outletId };
}
function parseWetArchive(content /*, showId */) {
  const data = JSON.parse(content);
  if (Array.isArray(data)) return data.filter((r) => r && (r.outletId || r.outlet)).map(normalizeWetRow);
  const reviews = (data && data.reviews) || [];
  const rich = reviews.filter((r) => r && (r.outletId || r.outlet));
  if (rich.length) return rich.map(normalizeWetRow);
  // Fall back to the star-table format.
  const ratings = (data && data.ratings) || [];
  return ratings
    .filter((r) => r && r.outlet)
    .map((r) => ({
      outlet: r.outlet,
      outletId: normalizeOutlet(r.outlet),
      critic: r.critic || 'Unknown',
      stars: r.stars != null ? r.stars : null,
      url: r.url || r.reviewUrl || '',
    }));
}

// ── NYC (Broadway / Off-Broadway) census readers ─────────────────────────────
// The NYC roundups list every critic, the same way the WE roundups do. Each
// reader is a pure fn(content, showId) -> [{outlet, critic, stars, url, outletId?}]
// and is playwright-FREE. We REUSE the existing per-source extractors rather than
// re-implement parsing (the drift trap). Two of them (Show Score, Playbill Verdict)
// run their real script bodies at require-time (no `require.main` guard) or ship
// as pure libs — so we pull the PURE lib extractors, never the scraper scripts.
//
// outletId: unlike the WET archives (which carry a FROZEN baked id from an old
// normalizeOutlet — see normalizeWetRow), these readers derive outletId LIVE at
// census time (normalizeOutlet(name) or resolveOutletFromUrl(url)). Live derivation
// is exactly what the WET lesson asks for, so it's safe to carry outletId through.

// BroadwayWorld "Review Roundup" article. Newer articles embed one JSON-LD
// BlogPosting per critic (author = "Outlet - Critic" or "Outlet"); older ones
// only have a single article with an articleBody of "Critic, Outlet: quote"
// pairs. Mirror extract-bww-reviews.js's extractReviewsFromFile precedence
// (BlogPosting first, articleBody fallback) so the census matches ingestion.
function parseBwwRoundup(content, showId) { // eslint-disable-line no-unused-vars
  const rows = [];
  const scripts = content.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g);
  for (const m of scripts) {
    let json;
    try { json = JSON.parse(m[1].replace(/[\x00-\x1F\x7F]/g, ' ')); } catch (_) { continue; }
    // BRO-8672: also BWW's live-blog roundups (one BlogPosting per review under a LiveBlogPosting); missed, the parser
    // fell back to articleBody and the census had no review URLs (Inter Alia 2026-12-01).
    const arr = require('./bww-roundup-jsonld').roundupBlogPostings(json);
    for (const j of arr) {
      if (!j || j['@type'] !== 'BlogPosting' || !j.author) continue;
      const authorName = Array.isArray(j.author) ? j.author[0] && j.author[0].name : j.author.name;
      if (!authorName) continue;
      let outlet = authorName, critic = '';
      if (authorName.includes(' - ')) {
        const parts = authorName.split(' - ');
        outlet = parts[0].trim();
        critic = (parts[1] || '').trim();
      }
      if (!outlet || isJunkOutlet(outlet)) continue;  // drop sentence-fragment "authors"
      rows.push({ outlet, critic: critic || 'Unknown', stars: null, url: j.url || '' });
    }
  }
  if (rows.length) return rows;
  // Fallback: single-article articleBody "Critic, Outlet:" pairs (older roundups).
  const jm = content.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  if (jm) {
    try {
      const j = JSON.parse(jm[1].replace(/[\x00-\x1F\x7F]/g, ' '));
      if (j.articleBody) {
        for (const p of parseArticleBodyReviews(j.articleBody)) {
          if (isJunkOutlet(p.outletRaw)) continue;
          rows.push({ outlet: p.outletRaw, critic: p.criticName || 'Unknown', stars: null, url: '' });
        }
      }
    } catch (_) { /* no fallback */ }
  }
  return rows;
}

// Did They Like It — extractReviewsFromDTLI is already exported + content-based
// (has a require.main guard, so requiring it is side-effect-free).
function parseDtli(content, showId, show) {
  let fn = null;
  try { ({ extractReviewsFromDTLI: fn } = require('../extract-dtli-reviews')); } catch (_) { return []; }
  if (!fn) return [];
  const raw = fn(content, showId) || [];
  // BRO-5532: a DTLI page for a title with an earlier staging lists that staging's notices too (Tristan & Yseult
  // 2026 at St. Ann's listed the November 2014 NYT / Daily News / TheaterMania reviews), and each one counted as an
  // owed review that kept t1-coverage:new-gaps-24h open. Judge each entry by its own date with the same gate Show
  // Score tiles use; an undated entry or an undated show fails open.
  let outOfRun = () => false;
  if (show) {
    try {
      const { isShowScoreTileDateOutOfRun } = require('./gap-ingest-policy');
      const { exemptionFor } = require('./show-score-production-window');
      // Same rule the Show Score path uses: a production listed as continuing the earlier staging keeps its older
      // notices unless it declares priorRuns (a transfer or remount whose earlier notices ARE this production's).
      const declared = Array.isArray(show.priorRuns) && show.priorRuns.length > 0;
      if (declared || !exemptionFor(show)) outOfRun = (r) => isShowScoreTileDateOutOfRun(r.publishDate, show);
    } catch (_) { /* fail open */ }
  }
  const kept = raw.filter((r) => r && r.outlet && !isJunkOutlet(r.outlet));
  const rows = kept
    .filter((r) => !outOfRun(r))
    .map((r) => ({ outlet: r.outlet, critic: r.criticName || r.critic || 'Unknown', stars: null, url: r.url || '' }));
  // A page whose every entry is an earlier staging's is not a broken parser: tell buildCensusFromArchives so it
  // does not raise a zero-extract alarm (non-enumerable, so the rows compare and spread as a plain array).
  Object.defineProperty(rows, 'droppedOutOfRun', { value: kept.length - rows.length, enumerable: false });
  return rows;
}

// Playbill "Verdict" article — the pure lib extractor returns
// {url, outlet, outletDomain, critic}. Resolve the canonical outletId off the
// review URL when possible (the anchor text can be a display name or a bare host).
function parsePlaybillVerdict(content, showId) {
  let fn = null;
  try { ({ extractReviewLinksFromArticle: fn } = require('./playbill-verdict-discover')); } catch (_) { return []; }
  if (!fn) return [];
  const raw = fn(content, showId) || [];
  const rows = [];
  for (const r of raw) {
    const resolved = r.url ? resolveOutletFromUrl(r.url) : null;
    const outletId = resolved && resolved.outletId ? resolved.outletId : (r.outlet ? normalizeOutlet(r.outlet) : null);
    if (!outletId || isJunkOutlet(outletId)) continue;
    rows.push({ outlet: r.outlet || outletId, critic: r.critic || 'Unknown', stars: null, url: r.url || '', outletId });
  }
  return rows;
}

// Show Score — SUPPLEMENTARY, soft-fail. Show Score server-renders only the first
// handful of critic tiles and the rest paginate via JS, so an archived page often
// captures ZERO review tiles (an asset-shell of CDN/font URLs). We resolve only
// URLs that map to a registry outlet; a 0-row result is NORMAL here (softFail),
// never a "broken extractor" alarm. Defensive because Show Score's own
// show-score-discover.js documents the SSR-partial behavior.
function parseShowScore(content, showId, show) { // eslint-disable-line no-unused-vars
  let fn = null;
  let tilesFn = null;
  try { ({ extractShowScoreReviewUrls: fn, extractShowScoreCriticTiles: tilesFn } = require('./show-score-discover')); } catch (_) { return []; }
  if (!fn) return [];
  // BRO-7965: a Show Score page for a title with a famous earlier staging lists that staging's critic tiles
  // (Elektra 2026 off-Broadway listed the 2022 Met Opera NYT / Observer / OperaWire reviews, tiles dated April 2022),
  // and every one counted as an owed review the night's grade then called missing. Judge each tile by its own
  // date with the same gate the ingest path uses (isShowScoreTileDateOutOfRun); undated tiles fail open.
  const outOfRun = new Set();
  const norm = (u) => String(u).replace(/&amp;/g, '&').split('#')[0];
  if (show && tilesFn) {
    const { isShowScoreTileDateOutOfRun } = require('./gap-ingest-policy');
    try {
      const tiles = tilesFn(content) || [];
      const openingYear = /^\d{4}-\d{2}-\d{2}$/.test(show.openingDate || '') ? Number(show.openingDate.slice(0, 4)) : null;
      // A labelled prior-production notice is not owed at this opening, even when
      // its date belongs to an inherited prior run or the page is exempt.
      for (const t of tiles) {
        if (openingYear && t.previousProduction && /^\d{4}-\d{2}-\d{2}$/.test(t.date || '') && Number(t.date.slice(0, 4)) < openingYear) outOfRun.add(norm(t.url));
      }
      // BRO-8308: the page-level SAME_PRODUCTION exemption keeps the PAGE; it does not make a tile from an earlier
      // era an owed review of tonight. The Dead, 1904 (Irish Rep remount, declared prior run 2024) owed 2016-18
      // NYT/THR/amNY/TheaterMania notices and failed the night. A show that DECLARES priorRuns has said which earlier
      // runs carry reviews, so tiles outside previews and those runs are dropped. An exempt show with no declared
      // priorRuns keeps every tile (BRO-7965), as before.
      const { exemptionFor } = require('./show-score-production-window');
      const declared = Array.isArray(show.priorRuns) && show.priorRuns.length > 0;
      if (declared || !exemptionFor(show, archiveCanonicalUrl(content))) {
        for (const t of tiles) if (isShowScoreTileDateOutOfRun(t.date, show)) outOfRun.add(norm(t.url));
      }
    } catch (_) { /* fail open */ }
  }
  const urls = (fn(content) || []).filter((u) => !outOfRun.has(norm(u)));
  const rows = [];
  const seen = new Set();
  for (const u of urls) {
    let resolved = null;
    try { resolved = resolveOutletFromUrl(u); } catch (_) { resolved = null; }
    if (!resolved || !resolved.outletId || seen.has(resolved.outletId)) continue;
    seen.add(resolved.outletId);
    rows.push({ outlet: resolved.outletId, critic: 'Unknown', stars: null, url: u, outletId: resolved.outletId });
  }
  return rows;
}

// Each source: archive subdir, file ext (default 'html'), and a reader
// fn(content, showId) -> [{outlet, critic, stars, url}]. Every source loaded here
// is playwright-FREE — the census runs inside the coverage audit, which must not
// spin up a browser. (The Stage scraper imports playwright, so we pull its pure
// extractor from lib/thestage-extract instead of requiring the scraper.)
//
// `market` selects the roundup set: London roundups for the West End, NYC roundups
// (BWW / DTLI / Playbill Verdict / Show Score) otherwise. Defaults to 'west-end'
// for backward compatibility with the original WE-only census callers.
function sourceExtractors(market = 'west-end') {
  if (market === 'nyc' || market === 'broadway' || market === 'off-broadway') {
    return [
      // validate:true → page-level cross-show guard (a roundup mis-saved under the
      // wrong show's id). Fails OPEN on unjudgeable titles, same as the WE sources.
      { name: 'bww-roundup', dir: 'bww-roundups', fn: parseBwwRoundup, validate: true },
      { name: 'dtli', dir: 'dtli', fn: parseDtli, validate: true, takesShow: true },
      { name: 'playbill-verdict', dir: 'playbill-verdict', fn: parsePlaybillVerdict, validate: true },
      // softFail: an archived Show Score page routinely captures 0 tiles (SPA
      // pagination) — that is not a broken parser, so it must not trip zeroExtract.
      // productionWindow (BRO-7967): Show Score reuses one slug for every production of a title, so an
      // archived page can be another production's (elektra-off-broadway-2026 archived the 2022 Met Opera
      // page; its NYT/Observer/OperaWire rows failed the press-night record). The scraper rejects such a
      // page on its next run, but the archive file stays and the census read it. Same date-window guard.
      { name: 'show-score', dir: 'show-score', fn: parseShowScore, validate: false, softFail: true, productionWindow: true, takesShow: true },
    ];
  }
  const { extractReviews } = require('../scrape-theatre-reviews');
  const sources = [
    // validate:true → page-level cross-show check before extracting. theatre.reviews
    // sometimes archives a DIFFERENT show's roundup under this show's id (War Horse →
    // Equus, 2026-06): the poller's verifyAggregatorUrl guard was added after some
    // archives were already cached, and the census reads cached archives without
    // re-checking. Re-validating here closes that gap.
    // claim → BRO-6968: the page's canonical URL must not be a round-up the TR matcher assigned to
    // another show (tr-archive-claim, BRO-6089). gather-reviews quarantines those at read time; the
    // census read them anyway (Into The Woods at The Bridge counted as The Bridge's census).
    { name: 'theatre-reviews', dir: 'theatre-reviews', fn: extractReviews, validate: true, claim: true },
  ];
  let extractLbo = null;
  try { ({ extractReviewsFromLBO: extractLbo } = require('../scrape-london-box-office-roundups')); } catch (_) {}
  if (extractLbo) sources.push({ name: 'lbo', dir: 'lbo-roundups', fn: extractLbo, validateGoesWrong: true });

  let extractStage = null;
  try { ({ extractReviews: extractStage } = require('./thestage-extract')); } catch (_) {}
  if (extractStage) sources.push({ name: 'thestage', dir: 'thestage-roundups', fn: extractStage, validateStageDate: true });

  sources.push({ name: 'westendtheatre', dir: 'westendtheatre', ext: 'json', fn: parseWetArchive, validateExtractedTitle: true, validatePostDate: true });
  return sources;
}

/**
 * BRO-6701: retired NYT archive hosts (theater.nytimes.com/mem/, query.nytimes.com) only carry pre-2008
 * reviews, so a roundup row there is an older production of a same-title show (Medea 2026 inherited one
 * from DTLI). Opt-in (unionCensus opts.dropLegacyArchive, press-night census only): historical shows through
 * ~2010 legitimately cite these hosts. Host match only; nothing is read out of the path.
 */
function isLegacyArchiveUrl(url) {
  return /^https?:\/\/(theater|query)\.nytimes\.com\//i.test(String(url || '').trim());
}

/**
 * BRO-8241: a census row whose only URL is the production's own venue or box-office page, a ticket seller or
 * tracking junk is not a review. Playbill's Verdict for Imitation of Life (2026-12-03) had no reviews yet and linked
 * The Shed's program page; the census counted "theshedorg" as a review the site lacked, the lane watchdog called the
 * lane stuck (live 0 of census 1) and pulled it off the night onto the slow path, and the press-night grade failed.
 * Reuses the canonical URL policy (classifyReviewUrl), limited to its HOST verdicts (venue .org hosts, ticketing,
 * census junk, content farms), and only when the host is no registered critic outlet (dctheaterarts.org, 4columns.org
 * and wnyc.org are .org critics) and the path never says "review" as a word (old AP wire hosts). Dry run over all 1,767 shows
 * with archives (2026-12-04): 51 of 22,331 rows dropped, 0 of them a URL in reviews.json.
 */
const NON_REVIEW_HOST_REASONS = new Set(['non-review-host', 'census-junk-host', 'ticketing-reseller', 'content-farm-lookalike', 'non-stage-review']);
function isNonReviewCensusUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  // Judge an archive.org copy by the page it archived.
  const { unwrapWaybackUrl } = require('./unwrap-wayback-url');
  const unwrapped = unwrapWaybackUrl(rawUrl);
  const url = (unwrapped && typeof unwrapped.url === 'string' && unwrapped.url) || rawUrl;
  let pathname;
  let host;
  try { const u = new URL(url); pathname = u.pathname; host = u.hostname.toLowerCase(); } catch (_) { return false; }
  // AP wire copy: resolveOutletFromUrl deliberately returns null for it (syndication guard), but it is a review host.
  if (/(^|\.)ap\.org$/.test(host)) return false;
  // "review" as a whole word in the path only: a ?utm=reviews tag or a /previews/ page must not save a venue page.
  if (/(^|[^a-z])reviews?([^a-z]|$)/i.test(pathname)) return false;
  const { classifyReviewUrl } = require('./non-review-url-patterns');
  const v = classifyReviewUrl(url);
  if (v.ok || !NON_REVIEW_HOST_REASONS.has(v.reason)) return false;
  return !resolveOutletFromUrl(url);
}

/**
 * Union per-source review arrays into a deduped census keyed by normalized outlet.
 * Keeps the entry with a URL; merges the source list. Pure — testable.
 * @param {Array<{source:string, reviews:Array}>} perSource
 * @returns {{entries:Array, count:number, sourcesPresent:string[], hadAnySource:boolean}}
 */
function unionCensus(perSource, opts = {}) {
  const byOutlet = new Map();
  const sourcesPresent = [];
  for (const { source, reviews } of perSource) {
    if (!Array.isArray(reviews) || reviews.length === 0) continue;
    sourcesPresent.push(source);
    for (const r of reviews) {
      if (opts.dropLegacyArchive && isLegacyArchiveUrl(r.url)) continue;
      // BRO-8241: every URL this row carries is a venue/ticket/junk page, so it names no review.
      const rowUrls = [...new Set([r.url, ...(Array.isArray(r.urls) ? r.urls : [])].filter(Boolean))];
      if (rowUrls.length && rowUrls.every(isNonReviewCensusUrl)) continue;
      // A source's own r.outletId always wins when present — some sources (e.g.
      // theatre-reviews) resolve shared-domain edition splits (telegraph vs
      // sunday-telegraph, timeout vs timeout-london) via byline/section text that
      // a bare URL domain can never disambiguate (see resolveOutletFromUrl's own
      // "eponymous wins" collision-rule comment); overriding that with the URL
      // guess silently mis-routed sunday-telegraph → telegraph (adversarial review
      // finding, BRO-90). URL resolution only kicks in as a fallback for sources
      // that DON'T set outletId at all — parseBwwRoundup is exactly that case: it
      // resolves purely off byline text via normalizeOutlet(r.outlet), which is
      // what let a stale/mismatched byline (e.g. "About Entertainment") beat a URL
      // that resolves cleanly to the correct registry outlet (#BRO-90).
      const urlResolved = (!r.outletId && r.url) ? resolveOutletFromUrl(r.url) : null;
      const outletId = r.outletId || (urlResolved && urlResolved.outletId) || normalizeOutlet(r.outlet || '');
      if (!outletId || isJunkOutlet(outletId)) continue;
      const existing = byOutlet.get(outletId);
      const entry = {
        outletId,
        outlet: r.outlet || outletId,
        critic: r.critic && r.critic !== 'Unknown' ? r.critic : (existing && existing.critic) || 'Unknown',
        stars: r.stars != null ? r.stars : (existing && existing.stars) ?? null,
        url: r.url || (existing && existing.url) || '',
        // every URL any source listed for the outlet (BRO-6701: exclusions must cover all of them)
        urls: [...new Set([...((existing && existing.urls) || []), ...(r.urls || (r.url ? [r.url] : []))])],
        sources: existing ? [...new Set([...existing.sources, source])] : [source],
      };
      byOutlet.set(outletId, entry);
    }
  }
  const entries = [...byOutlet.values()];
  return { entries, count: entries.length, sourcesPresent, hadAnySource: sourcesPresent.length > 0 };
}

/**
 * BRO-7050: a roundup that is PUBLISHED but absent from the archive must not read as "no census yet".
 * The review files record the live roundup URL (`bwwRoundupUrl`); when one exists and no bww-roundup
 * archive was parsed, the audit used to print NO CENSUS YET and count 0 gaps (2026-11-05 off-Broadway
 * openings: the-unbelievers had a published BWW roundup, no archive file, 5 reviews missing, "Shows with gaps: 0").
 * Pure: pass the review-text JSON objects and the census' sourcesPresent.
 * @returns {{missing:boolean, url:string|null}}
 */
// Flags meaning a review file is about ANOTHER production/show/article, so its roundup URL is that one's.
const OTHER_PRODUCTION_FLAGS = ['wrongProduction', 'wrongShow', 'wrongUrl'];

function publishedRoundupWithoutArchive(reviewFiles, sourcesPresent, showTitle) {
  if ((sourcesPresent || []).includes('bww-roundup')) return { missing: false, url: null };
  for (const f of reviewFiles || []) {
    const u = f && typeof f.bwwRoundupUrl === 'string' ? f.bwwRoundupUrl : '';
    if (!/^https?:\/\/[^ ]*review-roundup/i.test(u)) continue;
    // A file excluded as another production/show/URL carries THAT production's roundup, not this one's
    // (2026-11-18: two 2023 Bad Cinderella reviews, wrongProduction on the Lyric Hammersmith "Cinderella",
    // raised CENSUS ARCHIVE MISSING for a show that had not opened). duplicateOf is NOT in the list: a
    // duplicate is the same production, and can be the only carrier (avenue-q-west-end-2026/times-uk--clive-davis).
    if (OTHER_PRODUCTION_FLAGS.some((k) => f[k])) continue;
    // A roundup URL copied onto another show's file (cross-show misroute) must not raise a gap: the slug has to
    // carry a distinctive word of THIS show's title (e.g. "unbelievers"), when a title is known.
    if (showTitle) {
      const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'to']);
      const toks = String(showTitle).toLowerCase().split(/[^a-z0-9]+/).filter((t) => t && !STOP.has(t));
      const slug = u.toLowerCase();
      // Short titles must match fully; long titles (slugs truncate them) need at least half their words.
      const need = toks.length <= 3 ? toks.length : Math.ceil(toks.length / 2);
      if (toks.length && toks.filter((t) => slug.includes(t)).length < need) continue;
    }
    return { missing: true, url: u };
  }
  return { missing: false, url: null };
}

/**
 * Build the census for a show from archived roundups (archive-first, no network).
 * @param {string} showId
 * @param {object} [opts] { archiveDir, sources } injectable for tests
 */
/**
 * BRO-8419: the write-time WET guard (wet-archive-guard.js, BRO-6682) only ran in the scraper, so an archive
 * already on disk never got re-checked. True when it says the archive is another production's. Fails open
 * on unparseable content.
 */
function wetArchiveRejected(content, show) {
  let archive;
  try { archive = JSON.parse(content); } catch (_) { return false; }
  return !!require('./wet-archive-guard').postPredatesRun(show, archive);
}

function buildCensusFromArchives(showId, opts = {}) {
  const archiveDir = opts.archiveDir || ARCHIVE;
  // Market routing: WE shows read London roundups; everything else reads the NYC
  // roundup set. Callers pass `market` ('nyc'|'broadway'|'off-broadway'|'west-end')
  // or an injected `sources` array (tests). Defaults to WE for legacy callers.
  const sources = opts.sources || sourceExtractors(opts.market || 'west-end');
  // B1 (standingOutlets): a PSEUDO-source, appended only when the caller passes
  // an outlet registry — no archive file, so it's kept out of sourceExtractors()
  // to leave that function pure/archive-only for its existing tests. See
  // lib/standing-outlets.js for why this makes outlet silence a visible gap.
  const allSources = opts.outlets
    ? [...sources, { name: 'standing-outlets', pseudo: true, fn: standingOutletsSource }]
    : sources;
  const perSource = [];
  // Track which archives EXISTED vs which yielded 0 reviews. A file present but
  // extracting 0 (DOM drift / parser break) is otherwise indistinguishable from
  // "no roundup archived" — both collapse to no-census-yet, so a silently-broken
  // extractor masks itself as "still collecting" forever. zeroExtract lets the
  // audit alert on its own blindness (feedback_monitor_must_cover_own_output).
  const archivesPresent = [];
  const zeroExtract = [];
  const wrongRoundup = [];
  const wrongProductionPage = [];
  for (const s of allSources) {
    if (s.pseudo) {
      // No archive file, no network — computed directly from opts (e.g. the
      // outlet registry). Never counted in archivesPresent/zeroExtract: an
      // empty result here is a legitimate "no standing outlets configured
      // for this market", not a broken parser.
      let reviews = [];
      try { reviews = s.fn(showId, opts) || []; } catch (_) { reviews = []; }
      if (Array.isArray(reviews) && reviews.length) perSource.push({ source: s.name, reviews });
      continue;
    }
    const p = path.join(archiveDir, s.dir, `${showId}.${s.ext || 'html'}`);
    if (!fs.existsSync(p)) continue;
    archivesPresent.push(s.name);
    const html = fs.readFileSync(p, 'utf8');
    // Cross-show guard (theatre.reviews): the archived roundup is sometimes a
    // DIFFERENT show's page mis-saved under this id (War Horse → Equus). Validate the
    // PAGE (its <title>/canonical-slug/venue) against the show, NOT per review URL —
    // a roundup page names its own show, so this never false-drops a star/headline
    // slug the way per-entry token matching would (Cabaret → 'redmayne-kit-kat').
    // Reuses the exact guard the poller uses at fetch time (show-match-verifier).
    if (s.validate && opts.show && opts.show.title) {
      const v = verifyAggregatorUrl({ url: archiveCanonicalUrl(html), html, show: opts.show, openingDate: opts.show.openingDate });
      // Reject ONLY on a positive wrong-show verdict. 'no-significant-title-tokens'
      // means the guard couldn't judge (zero-token titles like "2:22") — fail OPEN
      // and let extraction + outlet-union be the safety net, rather than nuking a
      // genuine roundup we simply can't verify.
      if (!v.isValid && v.rejectReason !== 'no-significant-title-tokens') { wrongRoundup.push(s.name); continue; }
    }
    // The Goes Wrong series shares two title words across distinct shows.
    // The general one-token verifier cannot distinguish their roundup titles.
    if (s.validateGoesWrong && opts.show && /\bgoes wrong\b/i.test(opts.show.title || '')) {
      const { extractHtmlTitle, titleTokens } = require('./show-match-verifier');
      const title = extractHtmlTitle(html);
      if (/\bgoes wrong\b/i.test(title)) {
        const pageWords = new Set(title.match(/[a-z0-9]+/g) || []);
        const distinctive = titleTokens(opts.show.title).filter(t => t !== 'goes' && t !== 'wrong');
        if (distinctive.length && distinctive.every(t => !pageWords.has(t))) {
          wrongRoundup.push(s.name);
          continue;
        }
      }
    }
    // WET archives contain parsed JSON, not HTML. Only its independently
    // extracted article title can validate the show; `title` is our own label.
    if (s.validateExtractedTitle && opts.show && opts.show.title) {
      let extractedTitle;
      try { extractedTitle = JSON.parse(html).extractedTitle; } catch (_) { /* parser reports invalid archive */ }
      if (typeof extractedTitle === 'string') {
        const { normalizeTitle } = require('./title-match');
        const expected = normalizeTitle(opts.show.title);
        const actual = normalizeTitle(extractedTitle);
        const containsTitle = (longer, shorter) => (` ${longer} `).includes(` ${shorter} `);
        if (expected && actual && !containsTitle(expected, actual) && !containsTitle(actual, expected)) {
          wrongRoundup.push(s.name);
          continue;
        }
      }
    }
    // BRO-8419: a WET roundup post is matched to our show by title alone, so a same-title panto/revival
    // (Jack and The Beanstalk 2026 at Hackney Empire vs the 2022 Lyric Hammersmith post) fed other
    // productions' Telegraph/Times rows into the census as reviews owed tonight, failing the night forever.
    if (s.validatePostDate && opts.show && wetArchiveRejected(html, opts.show)) { wrongProductionPage.push(s.name); continue; }
    if (s.validateStageDate && opts.show) {
      const { extractStageArticleDate, checkAggregatorPageProduction } = require('./aggregator-page-production');
      const pageDate = extractStageArticleDate(html);
      if (pageDate && checkAggregatorPageProduction({ html, show: opts.show, pageDate }).outOfRun) {
        wrongProductionPage.push(s.name);
        continue;
      }
    }
    if (s.productionWindow && opts.show && (opts.show.openingDate || opts.show.previewsStartDate)) {
      const { checkPageProductionWindow } = require('./show-score-production-window');
      // Its own list, not wrongRoundup: the scraper already records the page as another production's and
      // drops its mapping, so there is nothing to re-fetch. wrongRoundup raises a major coverage-audit alarm
      // (80 NYC shows would alarm daily for a supplementary source).
      if (!checkPageProductionWindow(html, opts.show, archiveCanonicalUrl(html)).ok) { wrongProductionPage.push(s.name); continue; }
    }
    if (s.claim) {
      const { checkTrArchiveClaim, loadCoverageClaims } = require('./tr-archive-claim');
      if (!checkTrArchiveClaim(html, showId, opts.trClaims || loadCoverageClaims()).ok) { wrongRoundup.push(s.name); continue; }
    }
    let reviews = [];
    try { reviews = (s.takesShow ? s.fn(html, showId, opts.show) : s.fn(html, showId)) || []; } catch (_) { reviews = []; }
    // softFail sources (e.g. Show Score SPA shells) legitimately extract 0 from a
    // present archive — that is NOT a broken parser, so don't flag zeroExtract.
    if ((!Array.isArray(reviews) || reviews.length === 0) && !s.softFail && !(reviews && reviews.droppedOutOfRun > 0)) zeroExtract.push(s.name);
    perSource.push({ source: s.name, reviews });
  }
  return { ...unionCensus(perSource, { dropLegacyArchive: !!opts.dropLegacyArchive }), archivesPresent, zeroExtract, wrongRoundup, wrongProductionPage };
}

// Market-suffix tolerance: a roundup may label an outlet "Time Out"
// (normalizeOutlet → "timeout") while reviews.json carries the London variant
// "timeout-london" (and vice versa). Treat the bare id and its "-london"
// variant as the same outlet, else Time Out (et al.) would read missing on
// EVERY WE show → false-incomplete + dispatch storm. Codex ship-check #3.
function outletVariants(id) {
  const out = new Set([id]);
  if (id.endsWith('-london')) out.add(id.slice(0, -'-london'.length));
  else out.add(`${id}-london`);
  return [...out];
}
function outletInSet(set, id) {
  return outletVariants(id).some((v) => set.has(v));
}

/**
 * Per-candidate URL-level states for every entry in a census (Coverage Verdict
 * S2, task #906). A "candidate" is one censused (outletId, url) pair. Live
 * (present-and-scored) entries get state:'live'; everything else reuses
 * t1-ledger's classifyCell() states (GAP/IN_FLIGHT/SUPPRESSED/CIRCUIT_OPEN/
 * NO_REVIEW_EXPECTED) — the SAME vocabulary the T1 ledger already ships, per
 * the plan's "no new parallel machinery" rule.
 *
 * firstSeenAt is preserved across runs by looking up opts.prevCandidates (the
 * previous run's candidates array for this show) by outletId — mirrors
 * t1-ledger's mergeLedger firstSeenAt-birth contract so a candidate's age is
 * stable and derivable rather than resetting every run.
 *
 * Pure — no clock reads. Callers pass `now` explicitly (or omit it, which
 * makes every missing candidate read IN_FLIGHT, the fail-open default).
 *
 * @param {object} census  result of unionCensus / buildCensusFromArchives
 * @param {Set<string>} coveredScoredOutlets
 * @param {object} [opts]
 *   { suppressed, noReviewExpected, circuitOpen: Set<string>,
 *     now: string ISO, clockAnchor: string ISO — ("now" - "clockAnchor") is
 *     classifyCell's clockAgeHours; omit either to leave every candidate
 *     IN_FLIGHT (no measurable clock => never a GAP, per classifyCell's own
 *     fail-open rule),
 *     prevCandidates: Array<{outletId, firstSeenAt}> }
 * @returns {Array<{url:string, outletId:string, state:string, reason?:string, firstSeenAt:string|null}>}
 */
function candidateStatesFor(census, coveredScoredOutlets, opts = {}) {
  if (!census || !census.hadAnySource || census.count === 0) return [];
  const suppressed = opts.suppressed || new Set();
  const noReviewExpected = opts.noReviewExpected || new Set();
  const circuitOpen = opts.circuitOpen || new Set();
  const nowIso = opts.now || null;
  let clockAgeHours = null;
  if (opts.now && opts.clockAnchor) {
    const nowMs = Date.parse(opts.now);
    const anchorMs = Date.parse(opts.clockAnchor);
    if (Number.isFinite(nowMs) && Number.isFinite(anchorMs)) clockAgeHours = (nowMs - anchorMs) / 3600000;
  }
  // Candidate identity for firstSeenAt continuity is the URL when there is one,
  // and the outletId only when there isn't (citedNoUrl rows). Candidates are
  // URL-level, so one outlet can hold several: keying by outletId alone made a
  // brand-new sibling URL inherit its older sibling's firstSeenAt (first-wins),
  // back-dating the age S3's SLA surfaces will read. A URL with no prior row is
  // genuinely new and is born `now` — falling back to the outlet would recreate
  // the same back-dating.
  const prevByUrl = new Map();
  const prevByOutlet = new Map();
  for (const p of (opts.prevCandidates || [])) {
    if (!p) continue;
    if (p.url && !prevByUrl.has(p.url)) prevByUrl.set(p.url, p);
    if (p.outletId && !prevByOutlet.has(p.outletId)) prevByOutlet.set(p.outletId, p);
  }
  const firstSeenAtFor = (outletId, url) => {
    const prev = url ? prevByUrl.get(url) : prevByOutlet.get(outletId);
    return (prev && prev.firstSeenAt) || nowIso;
  };
  return census.entries.map((e) => {
    const firstSeenAt = firstSeenAtFor(e.outletId, e.url);
    if (outletInSet(coveredScoredOutlets, e.outletId)) {
      return { url: e.url || '', outletId: e.outletId, state: 'live', firstSeenAt };
    }
    const state = classifyCell({
      noReviewExpected: outletInSet(noReviewExpected, e.outletId),
      suppressed: outletInSet(suppressed, e.outletId),
      clockAgeHours,
      circuitOpen: outletInSet(circuitOpen, e.outletId),
    });
    return { url: e.url || '', outletId: e.outletId, state, reason: CELL_REASON[state], firstSeenAt };
  });
}

/**
 * Three-state completeness verdict. The audit owns "present-and-scored"; this
 * helper folds in the no-census-yet rule so empty/failed census is NEVER complete.
 *
 * @param {object} census  result of unionCensus / buildCensusFromArchives
 * @param {Set<string>} coveredScoredOutlets  outletIds present in reviews.json WITH assignedScore != null
 * @param {object} [opts] { suppressed: Set<string> — known-unfetchable censused outlets, plus the
 *   candidateStatesFor() opts (noReviewExpected/circuitOpen/now/clockAnchor/prevCandidates) }
 * @returns {{verdict:'complete'|'incomplete'|'no-census-yet', missing:Array, suppressedMissing:Array, candidates:Array}}
 */
function censusVerdict(census, coveredScoredOutlets, opts = {}) {
  if (!census || !census.hadAnySource || census.count === 0) {
    return { verdict: 'no-census-yet', missing: [], suppressedMissing: [], candidates: [] };
  }
  const suppressed = opts.suppressed || new Set();
  const missing = [];
  const suppressedMissing = [];
  for (const e of census.entries) {
    if (outletInSet(coveredScoredOutlets, e.outletId)) continue;       // present AND scored — good
    if (outletInSet(suppressed, e.outletId)) { suppressedMissing.push(e); continue; } // known-unfetchable: stays visible, blocks complete
    missing.push(e);
  }
  // Suppressed-but-missing still means we don't have everything → never "complete".
  const verdict = (missing.length === 0 && suppressedMissing.length === 0) ? 'complete' : 'incomplete';
  const candidates = candidateStatesFor(census, coveredScoredOutlets, opts);
  return { verdict, missing, suppressedMissing, candidates };
}

module.exports = {
  buildCensusFromArchives, requireArchiveDirectory, publishedRoundupWithoutArchive, unionCensus, isLegacyArchiveUrl, isNonReviewCensusUrl, censusVerdict, CI_UNFETCHABLE_OUTLETS,
  sourceExtractors, parseBwwRoundup, parseDtli, parsePlaybillVerdict, parseShowScore,
  standingOutletsSource, candidateStatesFor, outletVariants, outletInSet, wetArchiveRejected,
};
