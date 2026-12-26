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

module.exports = { makeOutletCanonicalizer, isTriagedOut, hasApprovedCriticName };
