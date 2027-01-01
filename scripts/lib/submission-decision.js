// Pure decisions for review-submission validation (BRO-6978).
//
// Two ways the old flow sent a submitter the wrong email:
//  1. A review we already list was returned as `reject`, so the submitter got
//     "we were unable to add it to our database" for a review that was live
//     on the site (NYSR / Rope, issue #1180; 9 of 22 rejects since September).
//  2. The LLM classifier rejected reviews from outlets in our own registry for
//     reasons that were wrong ("Off-West-End is not covered" #1074, a British
//     Theatre Guide URL "looks malformed" #1114, "this requires manual review"
//     returned as reject #1085).
// Duplicates now get their own outcome, and an LLM reject of a registered
// outlet goes to manual review instead of being closed.

const { urlFor } = require('./new-show-types');
const { isLocalOnlyShow } = require('./local-market');
const { isSocialMediaUrl } = require('./domain-filters');
const { lookupOutletForHost } = require('./outlet-canonicalize');
const { platformSuffixOf } = require('./host-suffix-lists');

const ALREADY_LISTED = 'already-listed';

function alreadyListedResult(duplicateCheck, show) {
  return {
    isValid: true,
    recommendation: ALREADY_LISTED,
    isDuplicate: true,
    existingLocation: duplicateCheck.location,
    reasoning: 'This review is already on Broadway Scorecard.',
    extractedData: {
      showId: duplicateCheck.showId || (show && show.id) || null,
      showTitle: (show && show.title) || null,
    },
    // Local-only shows have no public page, so no link (it would 404).
    showUrl: show && !isLocalOnlyShow(show) ? urlFor(show) : null,
  };
}

// The LLM may only close a submission outright when neither the outlet nor the
// show is known to us. It sees the link, never the page, so a reject of a
// registered outlet's review, or of a review of a show we list, is the
// classifier's doubt, not a verdict. BRO-10427: 6 of 192 submissions were
// closed this way with a real review of a listed show ("Off-Broadway, not
// Broadway", "future date", "critic name equals outlet").
function finalizeLlmRecommendation(llm, matchedOutlet, candidates = []) {
  if (!llm || llm.recommendation !== 'reject') return llm;
  if (!matchedOutlet && !candidates.length) return llm;
  const known = matchedOutlet ? `${matchedOutlet.displayName || matchedOutlet.id} is an outlet we track` : `${candidates[0].title} is a show we list`;
  return {
    ...llm,
    // person-hold-ok: classifier fallback; settle-review-submissions.js settles it by a three-model vote within 6h (BRO-9449)
    recommendation: 'needs-manual-review',
    reasoning: `Automatic check doubted this review, but ${known}, so three models vote on it. Classifier said: ${llm.reasoning || '(no reason given)'}`,
  };
}

// BRO-8605 (issue #1213): a review of a show's declared pre-London tour leg or
// earlier run (show.tourLegs / show.priorRuns) is the same production and the
// rebuild includes it (date-guard isWithinTourLeg / isWithinPriorRun). The
// classifier only saw "Bristol" and the prompt's "reject touring productions"
// rule, so it held it as outside our markets. declaredRunsNote tells it about
// the runs; approveDeclaredRunReview overrules a market-only doubt, but only
// when the URL's full date falls inside a declared tour leg with an end date.
// priorRuns marked inheritReviews:false are separate productions (BRO-5732),
// so they are never listed or used.
function inheritingPriorRuns(show) {
  return (Array.isArray(show && show.priorRuns) ? show.priorRuns : [])
    .filter(r => r && typeof r === 'object' && r.inheritReviews !== false);
}

function declaredRunsNote(show) {
  if (!show) return '';
  const fmt = (kind, r) => `${kind} ${r.startDate || r.openingDate || '?'} to ${r.endDate || r.closingDate || '?'}: ${r.venue || 'venue unknown'}`;
  return [
    ...(Array.isArray(show.tourLegs) ? show.tourLegs : []).filter(r => r && typeof r === 'object').map(r => fmt('tour leg', r)),
    ...inheritingPriorRuns(show).map(r => fmt('prior run', r)),
  ].join('; ');
}

function approveDeclaredRunReview(llm, candidates, reviewDate) {
  const v = llm && llm.validationDetails;
  if (!v || v.isCoveredMarket !== false) return llm;
  if (v.isValidUrl !== true || v.isReview !== true || v.isLegitimateOutlet !== true || v.showInDatabase !== true) return llm;
  // Full calendar date only: url-date.js returns month-only "YYYY-MM" for some
  // hosts, which parseDate shifts into the previous month.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(reviewDate || ''))) return llm;
  const showId = llm.extractedData && llm.extractedData.showId;
  const show = (candidates || []).find(s => s && s.id === showId);
  if (!show) return llm;
  // Tour legs only, and only with an explicit end date (no 180-day default):
  // a pre-transfer tour is the same company on the same dates. Prior runs stay
  // in the prompt note but never force an approval, since the by-date show
  // re-match ignores them and could move the review to a same-title sibling.
  const legs = (Array.isArray(show.tourLegs) ? show.tourLegs : []).filter(l => l && typeof l === 'object' && l.startDate && l.endDate);
  const { isWithinTourLeg } = require('./wrong-production-autoclear');
  if (!legs.length || !isWithinTourLeg(reviewDate, legs)) return llm;
  return {
    ...llm,
    isValid: true,
    recommendation: 'approve',
    declaredRunMatch: show.id,
    validationDetails: { ...v, isCoveredMarket: true },
    reasoning: `Covered: the review is dated ${reviewDate}, inside ${show.title || show.id}'s declared pre-transfer tour (${declaredRunsNote(show)}). Classifier said: ${llm.reasoning || '(no reason given)'}`,
  };
}

// Why a submission was turned down, as one of a few kinds the submitter email
// can describe truthfully. The old email listed three generic "common
// reasons", one of which ("an outlet we do not currently track") a critic
// from a tracked outlet received (#1180).
function blockedSubmissionRejectKind(url) {
  return isSocialMediaUrl(url) ? 'social-post' : 'not-a-review-page';
}

function rejectKind(result) {
  if (!result || result.recommendation !== 'reject') return '';
  if (result.rejectKind) return result.rejectKind;
  // LLM reject: only name a reason the classifier actually gave. A host we do
  // not match can still be a tracked critic (Substack, a new domain), so
  // anything less specific gets the neutral wording.
  const v = result.validationDetails || {};
  if (v.isReview === false) return 'not-a-review-page';
  if (v.isCoveredMarket === false) return 'outside-market';
  if (v.isLegitimateOutlet === false) return 'untracked-outlet';
  return 'other';
}

const { READER_REPLY_CLOSING_LINE } = require('./reader-reply-closing');
const { SIGNATURE } = require('./reader-voice');
// Signed by Tom like the feedback replies: the closing line says "let me know",
// and reply_to is the owner. Owner voice (BRO-9302): "I" never "we", and no
// trademark sign after Broadway Scorecard.
const SIGN_OFF = `${READER_REPLY_CLOSING_LINE}\n\n${SIGNATURE}`;

function approvedEmailText(reviewUrl) {
  return `Thanks for sending me your review. It's approved, and it'll show up on Broadway Scorecard shortly.\n\n${reviewUrl}\n\n${SIGN_OFF}`;
}

/**
 * The submitted link, for an email to the submitted address: only when its
 * site is a publication we know. Anyone can type someone else's address into
 * the form, and a link to an unknown site would then arrive in our name.
 */
function emailableLink(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    if (u.username || u.password || u.port) return '';
    // medium.com, substack.com and the like: anyone can publish there.
    if (platformSuffixOf(u.hostname.replace(/^www\./, '')) || isSocialMediaUrl(u.href)) return '';
    return lookupOutletForHost(u.hostname) ? u.href : '';
  } catch {
    return '';
  }
}

function rejectEmailText(kind, reviewUrl) {
  const why = {
    'no-url': "I couldn't find a link in the submission.",
    'social-post': "I can't check or archive posts on social platforms, so I don't add them. If it's a full review somewhere else, reply with the reviewer or publication and I'll take a look.",
    'not-a-review-page': "the link doesn't look like a review page to me (it looks like a listing, ticketing, database, news or press page). If it is a review, reply and I'll take another look.",
    'outside-market': "it looks like a review of a production outside the New York and London theater I cover. If that's wrong, reply and I'll take another look.",
    'untracked-outlet': "the publication isn't one I include yet. I add publications from time to time, so if you think this one belongs, reply and tell me a little about it.",
  }[kind] || "it didn't pass my automatic checks. If that looks wrong, reply and I'll take a look.";
  const known = emailableLink(reviewUrl);
  const link = known ? `:\n\n${known}\n\n` : '.\n\n';
  return `Thanks for sending me a review${link}I haven't added it, because ${why}\n\n${SIGN_OFF}`;
}

function alreadyListedEmailText(reviewUrl, showUrl) {
  const known = emailableLink(reviewUrl);
  return `Thanks for sending me this review${known ? `:\n\n${known}\n\n` : '. '}Good news: it's already on Broadway Scorecard${showUrl ? `, here:\n\n${showUrl}` : '.'}\n\n${SIGN_OFF}`;
}


// BRO-9449: scripts/settle-review-submissions.js re-runs a parked submission with the production three models
// agreed on (process-review-submission.yml input show_id). That vote already settled the two questions the classifier
// could not (is it a review we list, and of which production), so the run approves against that show. The ingest's
// own content checks still run on the fetched text.
function votedShow(showId, shows) {
  if (!showId) return null;
  return (shows || []).find((s) => s && s.id === showId) || null;
}

function applyVotedShow(llm, show) {
  if (!show) return llm;
  return {
    ...(llm || {}),
    recommendation: 'approve',
    votedShow: true,
    extractedData: { ...((llm && llm.extractedData) || {}), showId: show.id, showTitle: show.title },
    reasoning: `Three AI models agreed this is a review of ${show.title} (BRO-9449).${llm && llm.reasoning ? ` Classifier said: ${llm.reasoning}` : ''}`,
  };
}

module.exports = {
  votedShow,
  applyVotedShow,
  ALREADY_LISTED,
  alreadyListedResult,
  finalizeLlmRecommendation,
  declaredRunsNote,
  approveDeclaredRunReview,
  blockedSubmissionRejectKind,
  rejectKind,
  approvedEmailText,
  emailableLink,
  rejectEmailText,
  alreadyListedEmailText,
};
