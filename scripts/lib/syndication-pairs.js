/**
 * Known syndication pairs — shared across rebuild + gather-reviews.
 *
 * Same critic publishes at a primary outlet + one or more secondary outlets
 * simultaneously (wire service, content-sharing agreement). Secondary copies
 * are skipped at rebuild time even without an isSyndicatedDuplicate flag on file,
 * and gather-reviews uses this map to avoid creating duplicate files.
 *
 * Keys are lowercase critic names. Values are { primary, secondary[] } where
 * each entry is the outletId used in the review-texts filenames.
 *
 * Extracted per CLAUDE.md §15 so tests can require() the real data without
 * copying it. Added via Pattern Card #6.
 */
const { foldDiacritics } = require('./title-match');

const KNOWN_SYNDICATION_PAIRS = {
  'chris jones': { primary: 'chicagotribune', secondary: ['nydailynews'] },
  'kathleen campion': { primary: 'nytg', secondary: ['front-row-center'] },
  'tulis mccall': { primary: 'nytg', secondary: ['front-row-center'] },
  'stanford friedman': { primary: 'nytg', secondary: ['front-row-center'] },
  // BRO-9183: Billboard (then THR's sister title) ran his On Your Feet! review.
  'david rooney': { primary: 'hollywood-reporter', secondary: ['reuters', 'billboard'] },
  'alexandra lipari': { primary: 'newsday', secondary: ['entertainmenthour'] },
  'zachary stewart': { primary: 'theatermania', secondary: ['whatsonstage'] },
  'david gordon': { primary: 'theatermania', secondary: ['whatsonstage'] },
  'mark kennedy': { primary: 'ap', secondary: ['abc-news', 'collider', 'washington-times', 'minneapolis-star-tribune',
    // BRO-6054: AP wire reprints filed under the subscriber's outlet id
    'washpost', 'sfgate', 'huffpost', 'seattle-post-intelligencer', 'news-tribune', 'npr', 'boston-com', 'abscbnnewscom',
    // BRO-7207: NBC New York ran the AP wire review (mrs-doubtfire-2021: the ABC News AP copy word for word)
    'nbcny'] },
  // BRO-7272: Denver Post ran the AP wire review (same slug as the ABC News copy).
  'jennifer farrar': { primary: 'ap', secondary: ['abc-news', 'minneapolis-star-tribune', 'denver-post'] },
  'jocelyn noveck': { primary: 'ap', secondary: ['seattle-post-intelligencer'] },
  // BRO-6054: critics who repost their own review at a second outlet.
  // Mandell's New York Theater blog runs first; DC Theatre Scene and The Faster Times reprint it.
  'jonathan mandell': { primary: 'nyt-theater', secondary: ['dctheatrescene', 'faster-times'] },
  'simon jenner': { primary: 'fringereview', secondary: ['viewfromthegods'] },
  'samantha genzer': { primary: 'boston-com', secondary: ['newsbreak'] },
  'thom geier': { primary: 'thewrap', secondary: ['culturesauce'] },
  // NY1 aired a broadcast version of Cote's Time Out New York review ("Contributing critic David Cote of Time Out New York").
  'david cote': { primary: 'timeout', secondary: ['ny1'] },
  // BRO-7080: Sheward's Theater Life review is reprinted (most sentences verbatim)
  // on TotalTheater, whose body prints "Critic: David Sheward (Oct. 2026)."
  'david sheward': { primary: 'theater-life', secondary: ['totaltheater1'] },
  // BRO-7207: Newsday (amNY's owner until 2015) printed Windman's amNY review under his byline (jerusalem-2011:
  // same opening, "By Matt Windman", star line). amNY is the original.
  'matt windman': { primary: 'amny', secondary: ['newsday'] },
  // BRO-9183: WBEZ and the Sun-Times are one newsroom (Chicago Public Media) and run the same review at both sites. 13 of 14 shared
  // pairs were word for word on 2027-01-02, and each new one was counted twice until a later rebuild compared the texts.
  'mike davis': { primary: 'chicago-sun-times', secondary: ['wbez'] },
  'steven oxman': { primary: 'chicago-sun-times', secondary: ['wbez'] },
  // BRO-7207: Clarke's Theatre Thoughts post says "Original review written and commissioned" for Time Out Sydney and
  // repeats that review (whispering-jack-regional-2026).
  'justin clarke': { primary: 'timeout-sydney', secondary: ['theatre-thoughts-aus'] },
};

/**
 * BRO-7957: market-aware primacy. Chris Jones writes for the Chicago Tribune and, from 2024, the NY Daily News. On a
 * NYC show the Daily News copy is the home-market original and the Tribune copy is the reprint; elsewhere the Tribune
 * stays primary. Explicit per critic (no region inference). Gated on the SHOW (market + openingDate >= fromDate)
 * because pre-2024 nydailynews--chris-jones files often hold a different review (cats-1982, diana): flipping those
 * would ship a misattributed review. Without a show (no context) the default primacy above applies.
 */
const MARKET_PRIMACY_OVERRIDES = Object.freeze({
  'chris jones': Object.freeze({ markets: Object.freeze(['broadway', 'off-broadway']), fromDate: '2024-01-01', primary: 'nydailynews', secondary: Object.freeze(['chicagotribune']) }),
});

/** The override for this critic that applies to `show`, or null. */
function marketPrimacyOverride(criticName, show) {
  if (!criticName || !show) return null;
  const o = MARKET_PRIMACY_OVERRIDES[String(criticName).toLowerCase().trim()];
  if (!o) return null;
  const market = String(show.category || show.market || '').toLowerCase();
  const opening = String(show.openingDate || '').slice(0, 10);
  if (!o.markets.includes(market) || !opening || opening < o.fromDate) return null;
  return o;
}

/**
 * Returns the syndication config for a critic, or null if not a known syndicated critic.
 * @param {string} criticName - Lowercased critic name
 */
function getSyndicationConfig(criticName) {
  if (!criticName) return null;
  return KNOWN_SYNDICATION_PAIRS[criticName.toLowerCase().trim()] || null;
}

/**
 * Returns true if outletId is a secondary (syndicated copy) outlet for this critic.
 * @param {string} criticName
 * @param {string} outletId
 */
function isSecondaryOutlet(criticName, outletId) {
  const config = getSyndicationConfig(criticName);
  if (!config) return false;
  return config.secondary.includes(outletId);
}

/**
 * Publishing groups (BRO-2406): outlets under common ownership or a reprint partnership that reprint a
 * staff critic's review. Order = primacy (first = original publisher). Applies
 * to ANY critic with a real byline, not only critics hand-listed in
 * KNOWN_SYNDICATION_PAIRS — the third Chris Jones/Chicago Tribune recurrence
 * was a sibling of the same class (Tribune-group reprint) the per-critic map
 * could not anticipate.
 *
 * Observer/Guardian (BRO-6046): The Observer prints on theguardian.com, so the
 * Guardian API and web search file the Observer's weekly theatre column as
 * "guardian" while Theatre Record files the same column as "observer". The
 * observer copy holds the per-show section and is the primary; a same-critic
 * guardian copy of the same show is the reprint. Known limit: Broadway files
 * also use outletId "observer" for the New York Observer (observer.com), which
 * is not Guardian-owned. A critic who reviewed one show for both the NY
 * Observer and the Guardian would lose the guardian copy here; none existed
 * when this group was added (47 same-critic pairs checked, BRO-6046).
 */
const PUBLISHING_GROUPS = [
  ['chicagotribune', 'nydailynews', 'baltimoresun', 'hartford-courant', 'orlando-sentinel', 'south-florida-sun-sentinel'],
  ['observer', 'guardian'],
  // BRO-6054: SFGate is the San Francisco Chronicle's free site and reprints Chronicle reviews.
  ['san-francisco-chronicle', 'sfgate'],
  // BRO-6054: content partnership; the i newspaper printed theartsdesk reviews (often cut down) in 2019.
  // BRO-7207: sierz.co.uk is Aleks Sierz's own site; it reposts the review theartsdesk, the i or Tribune ran
  // (7 artsdesk, 2 i-paper and 1 Tribune show pairs, most sentences shared). The outlet id is Sierz's alone.
  ['artsdesk', 'i-paper', 'sierz-co-uk'],
  ['tribune', 'sierz-co-uk'],
  // BRO-7238: critic-owned sites that repost the review a publisher ran first (same date, same text). The outlet ids
  // are specific to one critic each, so a group-wide rule cannot misfire on another critic.
  ['dailybeast', 'timteeman'],          // Tim Teeman's own site reposts his Daily Beast pieces (13 shows)
  ['observer', 'cote-notices'],         // David Cote's newsletter reposts his Observer reviews (7 shows)
  ['allabouttheatreuk', 'sarahmonaghan'], // Sarah Monaghan's own site, three days after All About Theatre
  ['vulture', 'vu'],                    // 'vu' is a second filing of the Vulture review (same score, no date)
  ['theater-life', 'theatres-leiter-side', 'thedaviddesk2'], // Leiter's / Sheward's own blogs repost Theater Life
  // BRO-7237: Yahoo Entertainment reprints TheWrap's reviews under a yahoo.com URL (Robert Hofler's Wanted review,
  // 2026-11-08, ran at both). Yahoo is the reprint; TheWrap is the original.
  ['thewrap', 'yahoo'],
  // BRO-7207: Reuters carried The Hollywood Reporter's theatre reviews ("NEW YORK (Hollywood Reporter) -", Scheck's
  // lombardi-2010). Generalizes the per-critic David Rooney entry to every THR critic.
  ['hollywood-reporter', 'reuters'],
  // BRO-9183: Piedmont Exedra prints Local News Matters / Bay City News reviews, credited at the foot of the page.
  ['localnewsmatters', 'piedmontexedra'],
  // BRO-9183: critics who repost their own published review, most of it word for word, on a second site.
  ['broadwayworld', 'rachelweinbergreviews'],
  ['jewishnews', 'jonathan-baz'],
  ['artsdesk', 'theatrereviewsnorth'],
];

// Outlet ids of aggregator portals (review-normalization.js SYNDICATION_PORTAL_HOSTS: yahoo.com, msn.com, aol.com).
const SYNDICATION_PORTAL_OUTLETS = Object.freeze(['yahoo', 'msn', 'aol', 'headtopics', 'newsbreak']); // BRO-7416: + the two aggregators

// BRO-7416: aggregator portals. Head Topics and NewsBreak summarize another outlet's review: Head Topics prints the
// source as the author ("DEADLINE", file headtopics--deadline.json) and NewsBreak files null/staff bylines. A real
// byline goes through the same-critic portal rule (SYNDICATION_PORTAL_OUTLETS). A byline that names an outlet defers
// to that outlet's live files only (bylinelessPortalPrimaryFiles): a portal copy of an outlet we hold no live copy of
// stays (Phantom tour / Klein: no file at all; suffs-tour-2025: the clevescene original is a verified, flagged copy of
// the Head Topics file per BRO-6759, so the portal is the surviving copy by that decision).
const BYLINELESS_PORTAL_OUTLETS = Object.freeze(['headtopics', 'newsbreak']);

/** 1 for an aggregator portal (yahoo/msn/aol/headtopics/newsbreak), else 0. Used to break cross-outlet primary ties. */
function portalRank(outletId) { return SYNDICATION_PORTAL_OUTLETS.includes(String(outletId || '').toLowerCase()) ? 1 : 0; }

function isBylinelessPortalOutlet(outletId) {
  return BYLINELESS_PORTAL_OUTLETS.includes(String(outletId || '').toLowerCase());
}

const _slug = (v) => foldDiacritics(String(v || '')).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// ".../5051817846299-review-big-fish-at-the-broadwater" and ".../Review-BIG-FISH-at-The-Broadwater-20261206" share one headline.
// Under 5 words ("review-big-fish") is too little to call it the same article.
const _headline = (u) => {
  const sl = _slug(String(u || '').split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop()).replace(/^\d{6,}-/, '').replace(/-\d{8}$/, '');
  return sl.split('-').length >= 5 ? sl : null;
};
const _urlOf = (dir, f) => {
  try { return JSON.parse(require('fs').readFileSync(require('path').join(dir, f), 'utf8')).url; } catch { return null; }
};

/**
 * Files a byline-less portal copy defers to: other-outlet review files whose outlet prefix IS the outlet the portal
 * names, by its byline ("DEADLINE") or its own filename (`headtopics--deadline.json`), or the page a NewsBreak
 * address copies (same publisher, same headline). Portals and
 * unknown/unnamed shadows never count.
 * @param {string[]} fileNames show directory listing
 * @param {{criticName?:string, fileName?:string, url?:string, showDir?:string}} portal the portal copy being judged
 * @param {(o:string)=>string} [normalize] outlet normalizer
 */
function bylinelessPortalPrimaryFiles(fileNames, { criticName, fileName, url, showDir } = {}, normalize = (o) => o) {
  const named = new Set();
  const add = (v) => { const sl = _slug(v); if (sl) { named.add(sl); named.add(_slug(normalize(sl))); named.add(_slug(normalize(String(v).trim()))); } }; // display name first: 'Cleveland Scene' -> clevescene
  add(criticName);
  const m = /^[^-].*?--(.+?)(?:--on-.*|-\d+)?\.json$/.exec(fileName || '');
  if (m) add(m[1]);
  // newsbreak.com/broadwayworld-417742930/505...-<headline>: a copy without a byline keeps the publisher and the
  // original's headline in its address. Big Fish at the Broadwater counted BroadwayWorld's review twice (BRO-10446).
  // Both must match: another critic's or another city's BroadwayWorld review never displaces the copy.
  const nb = showDir ? /^https?:\/\/(?:www\.)?newsbreak\.com\/([a-z0-9-]+?)-\d+\/\d/i.exec(String(url || '')) : null;
  const copied = nb ? _headline(url) : null;
  const publisher = nb ? _slug(normalize(nb[1])) : null;
  const out = [];
  for (const f of fileNames || []) {
    const mm = /^(.+?)--.+\.json$/.exec(f);
    if (!mm || f === fileName || /^(unknown|unnamed)$/.test(mm[1])) continue;
    const o = _slug(normalize(mm[1]));
    if (SYNDICATION_PORTAL_OUTLETS.includes(o) || isBylinelessPortalOutlet(o)) continue;
    if (named.has(o) || named.has(_slug(mm[1])) || (copied && o === publisher && _headline(_urlOf(showDir, f)) === copied)) out.push(f);
  }
  return out;
}

/**
 * True when one of `primaryFiles` (bylinelessPortalPrimaryFiles) is live (isLiveSyndicationPrimary) and passes
 * `extraCheck(parsed, path)` (callers pass their includability test).
 */
function hasLiveBylinelessPortalPrimary(showDir, primaryFiles, { extraCheck, portalDate } = {}) {
  const fs = require('fs');
  const path = require('path');
  return (primaryFiles || []).some((f) => {
    try {
      const pPath = path.join(showDir, f);
      const p = JSON.parse(fs.readFileSync(pPath, 'utf8'));
      // The portal names an outlet, not a critic: a same-outlet review published days apart is a different article.
      if (portalDate && p.publishDate) {
        const { toDateMs } = require('./date-utils');
        const gap = Math.abs(toDateMs(portalDate) - toDateMs(p.publishDate)) / 864e5;
        if (Number.isFinite(gap) && gap > BYLINELESS_PORTAL_MAX_DAY_GAP) return false;
      }
      return isLiveSyndicationPrimary(p, pPath) && (!extraCheck || !!extraCheck(p, pPath));
    } catch { return false; }
  });
}
const BYLINELESS_PORTAL_MAX_DAY_GAP = 3;

function _isRealByline(criticName) {
  const c = String(criticName || '').toLowerCase().trim();
  return !!c && !/^(unknown|staff|n\/a|none|anonymous)$/.test(c);
}

/**
 * Outlet ids that, for this critic, are the primary publisher of a review that
 * `outletId` would merely be reprinting. Empty array = outletId is not a
 * syndicated secondary. Union of the per-critic map and publishing groups.
 */
function getSyndicationPrimaries(criticName, outletId, { sameCriticOutlets, show } = {}) {
  if (!_isRealByline(criticName) || !outletId) return [];
  const out = new Set();
  const cfg = getSyndicationConfig(criticName);
  const ovr = marketPrimacyOverride(criticName, show); // BRO-7957
  if (cfg && cfg.secondary.includes(outletId) && !ovr) out.add(cfg.primary);
  for (const group of PUBLISHING_GROUPS) {
    const i = group.indexOf(outletId);
    if (i > 0) group.slice(0, i).forEach(o => out.add(o));
  }
  if (ovr) {
    // The group order puts the Tribune ahead of the Daily News; for this critic on this show the two swap.
    if (outletId === ovr.primary) for (const o of ovr.secondary) out.delete(o);
    if (ovr.secondary.includes(outletId)) out.add(ovr.primary);
  }
  // BRO-7238: a portal carries other publishers' reviews, so a portal copy defers to ANY other outlet that holds the
  // same critic's review of the same show. Only callers that know those outlets (a show dir scan) pass them.
  if (SYNDICATION_PORTAL_OUTLETS.includes(outletId) && Array.isArray(sameCriticOutlets)) {
    for (const o of sameCriticOutlets) if (o && o !== outletId && !SYNDICATION_PORTAL_OUTLETS.includes(o)) out.add(o);
  }
  return [...out];
}

/**
 * Outlet prefixes of the same critic's files in a show directory
 * (`<outlet>--<criticSlug>` plus any REVIEW_FILE_SUFFIX_RE suffix), for the portal rule above. Portal files
 * (judged on the NORMALIZED prefix, so `yahoo-news--` counts) are left out: a
 * portal copy never defers to another portal, or to itself.
 * @param {string[]} fileNames
 * @param {string} criticName
 * @param {(o:string)=>string} [normalize] outlet normalizer (callers pass their own; default identity)
 */
function sameCriticOutletsFrom(fileNames, criticName, normalize = (o) => o) {
  const slug = criticFileSlug(criticName);
  if (!slug) return [];
  const re = new RegExp(`^(.+?)--${escapeRe(slug)}${REVIEW_FILE_SUFFIX_RE}$`);
  const out = new Set();
  for (const f of fileNames || []) {
    const m = re.exec(f);
    // 'unknown'/'unnamed' files are shadows that defer to the named copy (dedup-survivor.unknownOutletShadowTargets);
    // letting a portal defer to them back would drop both.
    if (m && !/^(unknown|unnamed)$/.test(m[1]) && !SYNDICATION_PORTAL_OUTLETS.includes(normalize(m[1]))) out.add(m[1]);
  }
  return [...out];
}

/**
 * THE one entry point for callers that can see the show directory (rebuild,
 * explainExclusion, dedup-survivor): per-critic pairs + publishing groups + the
 * portal rule. Callers without a directory (lane) keep getSyndicationPrimaries.
 * @param {string} criticName
 * @param {string} outletId normalized outlet id of the file being judged
 * @param {string[]|(()=>string[])} fileNames the show directory listing, or a thunk returning it
 * @param {(o:string)=>string} [normalize]
 */
function getSyndicationPrimariesInDir(criticName, outletId, fileNames, normalize, { show } = {}) {
  if (!SYNDICATION_PORTAL_OUTLETS.includes(outletId)) return getSyndicationPrimaries(criticName, outletId, { show });
  const names = typeof fileNames === 'function' ? fileNames() : fileNames; // a thunk: list the directory only for portal files
  return getSyndicationPrimaries(criticName, outletId, { sameCriticOutlets: sameCriticOutletsFrom(names, criticName, normalize), show });
}

/**
 * True when two review records are the same critic's article published at two
 * different outlets under a known syndication relationship (per-critic pair,
 * shared publishing group) or explicitly declared so by a human
 * (duplicateReason /syndicat/). Their URLs differ BY DEFINITION, so a
 * duplicateOf pointer between them must never be judged stale on URL mismatch.
 * @param {{criticName?:string,outletId?:string,duplicateReason?:string}} a record holding the pointer
 * @param {{criticName?:string,outletId?:string}} b pointer target
 * @param {(o:string)=>string} [normalize] outlet normalizer
 */
function isCrossOutletSyndicationPair(a, b, normalize = (o) => o) {
  if (!a || !b) return false;
  const oa = normalize(a.outletId || a.outlet || '');
  const ob = normalize(b.outletId || b.outlet || '');
  if (!oa || !ob || oa === ob) return false;
  const ca = String(a.criticName || '').toLowerCase().trim();
  const cb = String(b.criticName || '').toLowerCase().trim();
  if (!_isRealByline(ca) || ca !== cb) return false;
  if (/(^|[^a-z])(syndicated|reprint(ed)?|repost(ed)?)([^a-z]|$)/i.test(String(a.duplicateReason || ''))
      && !/\bnot\s+(syndicated|reprint|repost)/i.test(String(a.duplicateReason || ''))) return true;
  return getSyndicationPrimaries(ca, oa).includes(ob) || getSyndicationPrimaries(ca, ob).includes(oa);
}

/**
 * A rename-collision pair (BRO-5274): collect-review-texts renames a web-search file
 * when its criticName is overridden (variety--aramide-tinubu.json -> the real critic).
 * If the target filename already exists (an aggregator filed the same article under
 * another url form) it stamps duplicateOf + duplicateReason 'criticName-override-
 * collided-at-rename'. The write guard then cleared that pointer because the two url
 * forms differ, leaving two live copies of one article (53 key duplicates, 2026-10-13).
 * Same outlet, same real critic, same opening text = the same review: keep the pointer.
 *
 * @param {object} a the file carrying duplicateOf
 * @param {object} b the pointer target
 * @returns {boolean}
 */
function isRenameCollisionPair(a, b) {
  if (!a || !b || a.duplicateReason !== 'criticName-override-collided-at-rename') return false;
  // An index can carry the same review text as its permalink, but the rebuild
  // excludes that index. Do not protect a pointer that hides the usable copy.
  const { listingPageUrlReason } = require('./non-review-url-patterns');
  if (b.listingPageUrlManualClear !== true && listingPageUrlReason(b.url)
      && a.url && !listingPageUrlReason(a.url)) return false;
  // Same outlet, and the target must not point back (a mutual pair would loop).
  if (String(a.outletId || a.outlet || '').toLowerCase() !== String(b.outletId || b.outlet || '').toLowerCase()) return false;
  if (b.duplicateOf) return false;
  const ca = String(a.criticName || '').toLowerCase().trim();
  if (!_isRealByline(ca) || ca !== String(b.criticName || '').toLowerCase().trim()) return false;
  const head = (d) => foldDiacritics(String(d.fullText || d.text || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 240);
  const ha = head(a);
  return ha.length >= 120 && ha === head(b);
}

/** Filename slug for a critic, matching review-texts naming (punctuation -> '-'). */
/**
 * BRO-8657: what may follow `<outlet>--<criticSlug>` in a review file name. A collision copy (`-2`), an ingest URL-hash
 * copy (`-<hex6>`, ingest-collision.versionedReviewFilename; it must hold a digit so a hex-only word such as `-decade`
 * in a longer byline never matches: the corpus has a real critic `chip-deffaa`, and on 2026-12-02 none of its 35
 * hashed file names was all letters, so the rare all-letter hash is the cheaper miss) and the opening-night lane's night file (`--on-YYYY-MM-DD`, optionally URL-hashed,
 * trust-model.laneReviewFilename). The syndication matchers once knew only `-<n>`, so on Inter Alia (2026-12-01) the
 * lane's `chicagotribune--chris-jones--on-2026-12-01.json` never found its `nydailynews--...--on-...` primary and the
 * reprint shipped beside the original.
 */
const REVIEW_FILE_SUFFIX_RE = '(?:-\\d+|-(?=[a-f]*\\d)[0-9a-f]{6})?(?:--on-\\d{4}-\\d{2}-\\d{2}(?:-[0-9a-f]{6})?)?\\.json';
const escapeRe = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function criticFileSlug(criticName) {
  return foldDiacritics(String(criticName || '')).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** The slug of the person behind a name. A blog's account name ("rachelrweinberg") is filed under the person's name at the publisher
 *  (BRO-9183: 17 copies of Rachel Weinberg's BroadwayWorld reviews were not recognised, and each new one was published twice). */
const personSlug = (name) => criticFileSlug(require('./critic-name-fixes.json').fixes[String(name || '').trim()] || name);

/**
 * True when `fileName` is a primary-outlet file for this critic:
 * `<primary>--<criticSlug>.json`, with any suffix REVIEW_FILE_SUFFIX_RE allows (collision `-<n>`, URL-hash
 * `-<hex6>`, the opening-night lane's `--on-<night>[-<hex6>]`). Anchored, so `rob-weinert` never matches `rob-weinert-kendt`.
 */
function isPrimaryFileFor(fileName, primaries, criticName) {
  const slugs = [...new Set([criticFileSlug(criticName), personSlug(criticName)])].filter(Boolean);
  return slugs.some(slug => primaries.some(p => new RegExp(`^${escapeRe(p)}--${escapeRe(slug)}${REVIEW_FILE_SUFFIX_RE}$`).test(fileName)));
}

/**
 * A primary only shields its secondary if the primary will itself be scored.
 * Otherwise (crossOutletDuplicate, isNonReview, invalid tier, ...) BOTH copies
 * would be dropped and the critic's review vanishes from reviews.json.
 */
function isLiveSyndicationPrimary(d, filePath) {
  if (!d) return false;
  // BRO-7327: with a path, a self-pointing isSyndicatedDuplicate flag does not count (canonical predicate).
  const syndActive = filePath ? isSyndicatedDuplicateActive(d, filePath) : d.isSyndicatedDuplicate;
  // BRO-5245: a wrongShow file a person cleared in the rebuild gate ships, so it can be a primary.
  const { wrongShowExplicitlyCleared } = require('./review-guards');
  const wrongShowActive = d.wrongShow && !wrongShowExplicitlyCleared(d);
  return !(d.wrongProduction || wrongShowActive || d.crossOutletDuplicate || syndActive
    || d.isNonReview || d.nonReviewFlag || d.nonReviewContent || d.duplicateOf
    || d.contentTier === 'invalid');
}

/**
 * True when showDir holds a live primary file for this critic (the sibling
 * scan every syndication-dedup site repeats, BRO-5352). Callers compute
 * `primaries` themselves (getSyndicationPrimaries) so each keeps its own outlet
 * normalisation. `fileNames` reuses a listing the caller already has;
 * otherwise showDir is read, and an unreadable dir throws (callers decide).
 * `extraCheck(parsedPrimary, fullPath)` adds a caller-specific condition.
 * The match is by filename, so a primary file whose own byline names a
 * different critic (a misnamed file, e.g. observer--jesse-green.json holding
 * David Cote) never shields (BRO-6046).
 */
function hasLiveSyndicationPrimary(showDir, primaries, criticName, { fileNames, extraCheck } = {}) {
  const fs = require('fs');
  const path = require('path');
  const names = fileNames || fs.readdirSync(showDir);
  return names.some((f) => {
    if (!isPrimaryFileFor(f, primaries, criticName)) return false;
    try {
      const pPath = path.join(showDir, f);
      const p = JSON.parse(fs.readFileSync(pPath, 'utf8'));
      if (p.criticName && personSlug(p.criticName) !== personSlug(criticName)) return false;
      // BRO-7327: a stub primary does not shield the complete secondary it only teases.
      if (hasFullerSecondary(showDir, f, p, { show: _showFor(path.basename(showDir)) })) return false;
      return isLiveSyndicationPrimary(p, pPath) && (!extraCheck || !!extraCheck(p, pPath));
    } catch { return false; }
  });
}

/**
 * BRO-7327 cousin (BRO-4891 class): true when the record's syndicatedPrimaryFile names the
 * record itself. A file cannot be a syndicated copy of itself; the stale pointer is left
 * behind when the real primary was renamed or merged onto this filename, and honouring it
 * drops the outlet's only copy of the review (4 complete reviews recovered by this rule, e.g. Isherwood on
 * a-little-night-music-2009, Rooney on catch-me-if-you-can-2011). Pointer forms seen in data:
 * "<file>.json" (same show) and "<showId>/<file>.json". A pointer into ANOTHER show's folder
 * is not a self-pointer (handled by heal-dangling-syndication.js).
 * @param {object} data
 * @param {string} filePath the record's own path (…/<showId>/<file>.json)
 */
function isSelfSyndicationPointer(data, filePath) {
  const ptr = data && data.syndicatedPrimaryFile;
  if (typeof ptr !== 'string' || !ptr || typeof filePath !== 'string' || !filePath) return false;
  const path = require('path');
  const own = path.basename(filePath);
  const ownShow = path.basename(path.dirname(filePath));
  const parts = ptr.split('/').filter(Boolean);
  if (parts.length === 1) return parts[0] === own;
  if (parts.length === 2) return parts[1] === own && parts[0] === ownShow;
  return false;
}

/**
 * Canonical "is the isSyndicatedDuplicate flag excluding this file" predicate. Every
 * exclusion site (explainExclusion, the rebuild, scoring-delta, parity/composite mirrors)
 * calls this instead of reading the raw flag, so a self-pointing flag is ignored everywhere
 * at once. Without filePath the raw flag is honoured (conservative, previous behaviour).
 */
function isSyndicatedDuplicateActive(data, filePath) {
  if (!data || data.isSyndicatedDuplicate !== true) return false;
  return !isSelfSyndicationPointer(data, filePath);
}

const _fullerInFlight = new Set();
let _showMap = null;
/** Show record for show-dependent gates (closing-date guards); null map entry = unknown show (conservative: caller treats as excluded by explainExclusion). */
function _showFor(id) {
  if (!_showMap) {
    _showMap = new Map();
    try {
      const j = JSON.parse(require('fs').readFileSync(require('./shows-json-path').showsJsonPath(), 'utf8')); // BRO-8107: honours SHOWS_JSON_PATH
      for (const sh of (j.shows || j)) _showMap.set(sh.id, sh);
    } catch { /* no shows.json: undefined show, as before */ }
  }
  return _showMap.get(id);
}
const STUB_PRIMARY_TIERS = new Set(['truncated', 'excerpt', 'stub']);

/**
 * BRO-7327: true when `primaryData` (a KNOWN_SYNDICATION_PAIRS primary file) is only a
 * stub (truncated/excerpt/stub tier) and a sibling secondary file for the same critic
 * is a live, scored, complete copy. Mandell's New York Theater post for grand-horizons-2020
 * was a ~150-word teaser ("Posted in ... DC Theatre Scene") ingested from Show Score, yet it
 * shielded the full 982-word DC Theatre Scene review, so the live site carried the stub (77)
 * and lost the complete review (85). The stub then yields: it is the copy, the complete
 * secondary is the review.
 * @param {string} showDir
 * @param {string} primaryFileName
 * @param {object} primaryData parsed primary file
 * @param {{fileNames?: string[]}} [opts]
 */
function hasFullerSecondary(showDir, primaryFileName, primaryData, { fileNames, show } = {}) {
  return findFullerSecondaryFile(showDir, primaryFileName, primaryData, { fileNames, show }) !== null;
}

/**
 * The unique complete replacement for a stub primary, or null. BRO-7393:
 * forScoring checks eligibility before a score exists; publishing callers keep
 * requiring a valid score so a failed scoring attempt cannot drop the primary.
 */
// BRO-9286: a primary filed 'complete' that holds well under half of the secondary's full text is a paywall teaser
// misfiled as complete (Galileo 2026: the Daily News page gave a 628-char teaser, scored 70 at low confidence, while
// the same Chris Jones review ran in full at the Chicago Tribune and scored 66; a session fixed it by hand).
const THIN_PRIMARY_RATIO = 0.5;
const THIN_PRIMARY_MIN_SECONDARY_CHARS = 3000;
const bodyLen = (d) => String((d && d.fullText) || '').trim().length;
/** Is this 'complete' primary only a teaser of the secondary's full text? Needs both bodies (false without them). */
function isThinCompletePrimary(primaryData, sec) {
  const sl = bodyLen(sec), pl = bodyLen(primaryData);
  // A teaser is short in absolute terms too: a full 6k review never gives way to a 21k portal page (Rhinoceros 2026,
  // boston-com vs newsbreak), however the ratio falls.
  return pl > 0 && pl < THIN_PRIMARY_MIN_SECONDARY_CHARS && sl >= THIN_PRIMARY_MIN_SECONDARY_CHARS && pl < sl * THIN_PRIMARY_RATIO;
}

/**
 * BRO-10476: a copy named only by its outlet's defaultCritic is invisible to the
 * fuller-secondary lookup (it finds files by critic slug), so a stub or teaser at
 * the paper must not displace its full text.
 */
function outranksPrimary(primaryData, copy) {
  if (!copy || copy.contentTier !== 'complete') return false;
  return STUB_PRIMARY_TIERS.has(primaryData.contentTier) || isThinCompletePrimary(primaryData, copy);
}

function findFullerSecondaryFile(showDir, primaryFileName, primaryData, { fileNames, forScoring = false, show, readSecondary } = {}) {
  if (!primaryData || primaryData.manualContentTier) return null;
  const stubPrimary = STUB_PRIMARY_TIERS.has(primaryData.contentTier);
  if (!stubPrimary && primaryData.contentTier !== 'complete') return null;
  const critic = primaryData.criticName;
  const ovr = marketPrimacyOverride(critic, show); // BRO-7957: the Daily News is the primary on a NYC-era show
  const config = ovr ? { primary: ovr.primary, secondary: ovr.secondary } : getSyndicationConfig(critic);
  if (!config || !isPrimaryFileFor(primaryFileName, [config.primary], critic)) return null;
  const fs = require('fs');
  const path = require('path');
  let names;
  // BRO-8904: `readSecondary(name)` lets the lane ask the same question of reviews.json rows (no files): the rows are
  // already past the include gates and scored, so the file-only exclusion chain is replaced by "live and scored".
  try { names = fileNames || fs.readdirSync(showDir); } catch { return null; }
  // Conservative on purpose (BRO-7327 review): exactly ONE secondary file for this critic may exist
  // (two complete secondaries would both ship once the primary stands aside = double count), and it
  // must itself be includable by the full rebuild gate chain (else both copies would be dropped).
  // Count EVERY other-outlet file for this critic (publishing-group siblings also ship), not only config.secondary.
  const slug = criticFileSlug(critic);
  const others = names.filter((f) => new RegExp(`--${escapeRe(slug)}${REVIEW_FILE_SUFFIX_RE}$`).test(f) && !isPrimaryFileFor(f, [config.primary], critic));
  const secFiles = others.filter((f) => isPrimaryFileFor(f, config.secondary, critic));
  if (others.length !== 1 || secFiles.length !== 1) return null;
  const secPath = path.join(showDir, secFiles[0]);
  if (_fullerInFlight.has(secPath)) return null; // explainExclusion(sec) -> hasLive... -> back here
  _fullerInFlight.add(secPath);
  try {
    const sec = readSecondary ? readSecondary(secFiles[0]) : JSON.parse(fs.readFileSync(secPath, 'utf8'));
    if (!sec) return null;
    if (sec.criticName && criticFileSlug(sec.criticName) !== criticFileSlug(critic)) return null;
    if (!(sec.contentTier === 'complete' && isLiveSyndicationPrimary(sec, secPath))) return null;
    if (!stubPrimary && !isThinCompletePrimary(primaryData, sec)) return null;
    if (readSecondary) return typeof sec.assignedScore === 'number' ? secFiles[0] : null;
    const guards = require('./review-guards');
    if (!forScoring && !(typeof sec.assignedScore === 'number' && guards.hasValidScore(sec))) return null;
    return guards.explainExclusion(sec, _showFor(sec.showId), secPath, { ignoreKnownSyndication: true, forScoring }) === null ? secFiles[0] : null;
  } catch { return null; } finally { _fullerInFlight.delete(secPath); }
}

module.exports = {
  outranksPrimary, criticFileSlug, REVIEW_FILE_SUFFIX_RE, isPrimaryFileFor, isLiveSyndicationPrimary, hasLiveSyndicationPrimary, hasFullerSecondary, findFullerSecondaryFile, isThinCompletePrimary,
  isSelfSyndicationPointer, isSyndicatedDuplicateActive,
  KNOWN_SYNDICATION_PAIRS, MARKET_PRIMACY_OVERRIDES, marketPrimacyOverride, PUBLISHING_GROUPS, SYNDICATION_PORTAL_OUTLETS, BYLINELESS_PORTAL_OUTLETS, isBylinelessPortalOutlet, portalRank, bylinelessPortalPrimaryFiles, hasLiveBylinelessPortalPrimary, sameCriticOutletsFrom, getSyndicationPrimariesInDir, getSyndicationConfig, isSecondaryOutlet,
  getSyndicationPrimaries, isCrossOutletSyndicationPair, isRenameCollisionPair,
};
