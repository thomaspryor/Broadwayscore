/**
 * cross-outlet-triage.js — the single exclusion predicate for
 * audit-cross-outlet-attributions.js.
 *
 * The audit runs two independent scans (the playbill-bleed scan and the
 * default-critic-of scan). Each used to inline its own list of "already
 * triaged, do not report" checks, and they DIVERGED: the bleed scan skipped
 * files flagged wrongProduction/wrongShow, the default-critic-of scan did not.
 *
 * A file flagged wrongShow is already excluded from scoring by review-guards,
 * so re-reporting it as an untriaged cross-outlet suspect is noise that no
 * amount of cross-outlet triage can clear — the file is not a cross-outlet
 * problem at all. That divergence held the CI acceptance test
 * ('no unreviewed cross-outlet attribution suspects remain') red on exactly
 * one file: the-other-place-2026/minneapolis-star-tribune--mark-kennedy.json,
 * a January 2013 review already flagged wrongShow.
 *
 * Both scans now call this. Changing an exclusion changes both by
 * construction, which is the point.
 */

const { approvedFixStillBound } = require('./approved-fix-flag');
const { normalizeCriticForCoverage } = require('./multi-critic-serp');
const { isUnverifiable } = require('./cross-outlet-byline');
const { textHash } = require('./junk-page-settlement');
const { hostMatchesOutletDomain } = require('./outlet-domain-validation');

/**
 * True when a review-text record has already been triaged out and must not be
 * reported as an unreviewed cross-outlet suspect.
 *
 * @param {object} d parsed review-text JSON
 * @param {(d: object) => (string|null)} explainExclusion review-guards' canonical
 *   exclusion explainer, injected so this stays a pure function.
 * @returns {boolean}
 */
function isTriagedOut(d, explainExclusion) {
  if (!d || typeof d !== 'object') return false;
  // A human/agent checked the page byline and confirmed the pairing is legit.
  if (d.crossOutletVerified === true) return true;
  // BRO-7391: an approved data plan (approvedFixes, execute-approved-fix) set this
  // exact criticName from the page's own byline. That is the same evidence a
  // crossOutletVerified stamp records, but plans never wrote the stamp, so the
  // audit re-reported every human-verified re-credit (BRO-8038: wicked-2003
  // TheaterMania re-credited to Peter Filichia by plan fc2f07f3).
  if (hasApprovedCriticName(d)) return true;
  // BRO-10359: a person set the name, or its page gave no name on two separate days (settle-cross-outlet-bylines.js).
  if (d.criticNameManual === true || isUnverifiable(d)) return true;
  // Already recorded as a bad attribution; reporting it again is noise.
  if (d.wrongAttribution === true) return true;
  // Excluded from scoring for being the wrong production/show. Whatever outlet
  // it is credited to, it is not a cross-outlet attribution question.
  //
  // Asked through explainExclusion, NOT the raw flags. Those flags are
  // clearable — manual clear, override, human-reviewed-false, and a
  // freshness-bounded auto-clear — and 369 of 42,418 review files corpus-wide
  // carry one while still being canonically includable, i.e. scored and live on
  // the site. Testing the raw flag would hide those live files from the audit
  // that exists to check their attribution. Cleared means scored, and scored
  // means its outlet/critic pairing still matters.
  const reason = explainExclusion(d);
  if (reason === 'wrongShow' || reason === 'wrongProduction') return true;
  // BRO-9811: a multi-critic roundup page (BWW "Review Roundup", Playbill verdicts...) is excluded
  // from scoring and has no single byline. Enrichment can stamp one quoted critic's name on it
  // (the-pass-off-broadway-2026 broadwayworld--jonathan-mandell.json), and fullText mode then
  // cannot find that byline in the truncated page. Same reasoning as the wrong-show flags: not an
  // attribution question. Asked through explainExclusion, so a cleared roundup flag still audits.
  if (reason === 'isRoundupArticle') return true;
  // NOT excluded: duplicateOf. It was added here and then removed on review.
  // Scoring's isScoreable() does group it with the wrong-show flags, but
  // duplication and attribution are INDEPENDENT dimensions: a duplicated
  // syndicated article can still carry the wrong outlet's critic, and that is
  // precisely the contamination this audit exists to surface. Skipping it would
  // hide a real misattribution merely because scoring ignores that row. The
  // wrong-show flags are different -- they say the file is not about this show
  // at all, so its outlet/critic pairing is not a question this audit can even
  // ask.
  return false;
}

/**
 * True when an approved fix set criticName to the record's CURRENT criticName and
 * the content it judged is still the record's content (a later rewrite of the
 * byline or the article drops the evidence).
 *
 * @param {object} d parsed review-text JSON
 * @returns {boolean}
 */
function hasApprovedCriticName(d) {
  if (!d || !Array.isArray(d.approvedFixes) || typeof d.criticName !== 'string' || !d.criticName) return false;
  return d.approvedFixes.some((f) => f && f.field === 'criticName' && f.newValue === d.criticName
    && approvedFixStillBound(f, d));
}

/**
 * Exact registry-alias canonicalizer (BRO-4695). Built from the SAME registry
 * document the audit reads, so aliases and defaultCritic homes can never come
 * from two different checkouts. Deliberately NOT normalizeOutlet(): that does
 * fuzzy prefix matching, which would silently clear real suspects.
 *
 * @param {{_aliasIndex?: Object<string,string>}} registryDoc parsed outlet-registry.json
 * @returns {(id: string) => string}
 */
function makeOutletCanonicalizer(registryDoc) {
  const idx = (registryDoc && registryDoc._aliasIndex) || {};
  return (id) => {
    if (!id) return id;
    const hit = idx[String(id).toLowerCase()];
    return typeof hit === 'string' && hit ? hit : id;
  };
}

// Byline zone for the --include-fulltext inline-verify check. A plain
// whole-body substring search (ship-check adversarial finding, 2026-08-04)
// wrongly auto-cleared book-of-mormon-2011/guardian--david-cote.json: its
// text merely CITES "David Cote is chief theatre critic of Time Out New
// York" as an authority quote 2845 chars in, nowhere near an actual byline —
// yet the loose match silently marked it verified-forever. Real bylines
// cluster in two zones: a leading "By NAME" / "Review by NAME" line (most
// outlets), or a trailing "--NAME OutletName, address" signature block
// (confirmed pattern: lighting-sound-america). Restrict the match to those.
const LEADING_BYLINE_CHARS = 400;
/** `prefix` then the critic's name, tolerant of spacing drift; null when there is no name. */
function byNamePattern(criticName, prefix) {
  const nameTokens = String(criticName || '')
    .split(/\s+/)
    .filter(Boolean)
    .map((tok) => tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return nameTokens.length ? new RegExp(`${prefix}${nameTokens.join('[\\s.]+')}\\b`, 'i') : null;
}
function bylineConfirmedInFullText(criticName, fullText) {
  const normCritic = normalizeCriticForCoverage(criticName);
  if (!normCritic || !fullText) return false;
  const text = String(fullText);
  if (normalizeCriticForCoverage(text.slice(0, LEADING_BYLINE_CHARS)).includes(normCritic)) {
    return true;
  }
  // Trailing/inline signature: "by NAME", "--NAME", or an em/en-dash before
  // NAME, anywhere in the raw text. Built from the individual name tokens so
  // punctuation/whitespace drift in scraped text (double spaces, curly
  // apostrophes) doesn't break the match the way a literal-string search would.
  const signatureRe = byNamePattern(criticName, '(?:\\bby\\s+|--\\s*|[\\u2013\\u2014]\\s*)');
  if (!signatureRe) return false;
  return signatureRe.test(text);
}

/**
 * True when the page the junk-page settler set aside (BRO-10085) carries this
 * critic's byline. The settler moves a multi-show or mis-flagged page from
 * fullText to wrongFullText and scores the listed quote instead. The page is
 * then no longer the scored text, but it is still the page at this record's own
 * url, so its byline is still proof of who wrote it for that outlet. Without
 * this, every settled row lost its proof and came back as a suspect
 * (bandstand-2017 artsfuse--iris-fanger, "By Iris Fanger" on the page).
 *
 * Stricter than bylineConfirmedInFullText, because some set-aside pages really
 * are junk (a homepage teaser list can print "by NAME" for anyone): the page
 * must sit on this outlet's own registered domain, and a line near the top must
 * start "By NAME". It answers only "does this critic write for this outlet", the
 * same question as the audit's repeat-appearance rule, not whether the page
 * holds the listed quote. Not used when the url was swapped (junkUrl) or when
 * wrongFullText is not the page that was set aside.
 *
 * @param {object} d parsed review-text JSON
 * @param {object} registryDoc parsed outlet-registry.json
 * @returns {boolean}
 */
function setAsidePageConfirmsByline(d, registryDoc) {
  const aside = d && d.junkPageSetAside;
  if (!aside || !aside.textHash || !d.url || d.junkUrl || typeof d.wrongFullText !== 'string') return false;
  if (textHash(d.wrongFullText) !== aside.textHash) return false;
  if (hostMatchesOutletDomain(d.url, d.outletId, registryDoc) !== true) return false;
  return byNamePattern(d.criticName, '(?:^|\\n)\\s*by\\s+')?.test(d.wrongFullText.slice(0, LEADING_BYLINE_CHARS)) === true;
}

/**
 * "Does this critic write for this outlet anyway?", from the published reviews.
 *
 * The rule is one published review of ANOTHER show. It used to be written as "more than one row in
 * reviews.json", which assumes the judged file is one of the rows. A review waiting for a score is not in reviews.json,
 * so its critic's one other review there was mistaken for the file itself and the pairing was reported (BRO-9811:
 * these-paper-bullets-off-broadway-2015 nytg--diandra-rivera, whose Smart People review for the same outlet is live).
 *
 * @param {Array<{showId:string, outletId:string, criticName:string}>} reviews published reviews
 * @param {(id:string)=>string} canonOutlet
 * @returns {(canonId:string, criticName:string, showId:string) => boolean}
 */
function buildRepeatAppearances(reviews, canonOutlet) {
  const showsOf = new Map();
  for (const r of reviews) {
    const key = `${canonOutlet(r.outletId)}||${r.criticName}`;
    if (!showsOf.has(key)) showsOf.set(key, new Set());
    showsOf.get(key).add(r.showId);
  }
  return (canonId, criticName, showId) => {
    const shows = showsOf.get(`${canonId}||${criticName}`);
    return !!shows && (shows.size > 1 || !shows.has(showId));
  };
}

/**
 * BRO-10147: the critic name was read off the outlet's own page by the byline enricher (criticEnrichedFrom
 * 'page-byline:<fetcher>'). Newsday prints the byline outside the article body, so the stored text never repeats it.
 */
function enrichedPageConfirmsByline(d, registryDoc) {
  return /^page-byline:/.test(String((d && d.criticEnrichedFrom) || ''))
    && hostMatchesOutletDomain(d.url, d.outletId, registryDoc) === true;
}

module.exports = {
  enrichedPageConfirmsByline,
  makeOutletCanonicalizer, isTriagedOut, hasApprovedCriticName,
  bylineConfirmedInFullText, setAsidePageConfirmsByline, buildRepeatAppearances,
};
