'use strict';

// Checks one Deep Research claim against the page it cites (BRO-5647).
// Deep Research reports attach figures to the wrong show: a $2.3M budget from
// a Sea Wall / A Life article came back as Celebrity Autobiography's, and
// Just in Time's $12.5M as Beaches'. A claim counts only when the cited page
// states it next to this show's title, so a figure lifted from a neighbouring
// paragraph or another show's article fails here. The same rules the apply
// path uses decide it: verifyFigure for money, the recoupment production guard
// for outcomes, and the trusted-host list for whether it can land as reported.
const { decodeHtmlEntities } = require('./text-cleaning');
const { verifyFigure, pageText, showTitleForms } = require('./commercial-source-verify');
const { buildShowTitleVariants, normalizeForMention } = require('./show-title-variants');
const { checkRecoupmentProduction, nonBroadwayMarker } = require('./recoupment-production-guard');
const { TRUSTED_RECOUPMENT_HOSTS } = require('./trusted-recoupment-domains');
const { secIssuer, confirmFormD } = require('./sec-form-d-page');

const FIELD_KEYS = { capitalization: 'capitalization', 'weekly running cost': 'weeklyRunningCost' };
const OUTCOME_FIELD = 'outcome for investors';
// Reports name fields loosely. A Form D's offering amount is checked as capitalization;
// it is the ceiling, so a mismatch can mean the filing states a lower capitalized amount.
const FIELD_ALIASES = {
  capitalization: 'capitalization', sec_offering_amount: 'capitalization',
  'weekly running cost': 'weekly running cost', weekly_running_cost: 'weekly running cost', weeklyrunningcost: 'weekly running cost',
  outcome: OUTCOME_FIELD, 'outcome for investors': OUTCOME_FIELD, outcome_for_investors: OUTCOME_FIELD,
};
const HEDGE_RE = /^(?:up to|nearly|about|roughly|approximately|around|almost|~)\s*/i; // "just under X" and "a little over X" are not X: left unparsed
// A page this short is a paywall, consent wall or error page, never the article. SEC filings are exempt.
const MIN_ARTICLE_CHARS = 600;

function hostOf(url) {
  try { const u = new URL(url); return u.protocol === 'https:' ? u.hostname.replace(/^www\./, '') : null; } catch { return null; }
}
const isSec = (host) => host === 'sec.gov' || (host || '').endsWith('.sec.gov');

/** Whether the page's source counts as reported for the apply path (commercial-source-verify.js). */
function isTrustedHost(url) {
  const host = hostOf(url);
  return !!host && (isSec(host) || TRUSTED_RECOUPMENT_HOSTS.has(host));
}

/** Whether the claim's quote (or an 8-word run of it, since reports re-punctuate) appears on the page. */
function quoteOnPage(quote, text) {
  const q = normalizeForMention(quote || '');
  if (q.length < 20) return false;
  const t = ` ${normalizeForMention(text)} `;
  if (t.includes(` ${q} `)) return true;
  const words = q.split(' ');
  for (let i = 0; i + 8 <= words.length; i++) if (t.includes(` ${words.slice(i, i + 8).join(' ')} `)) return true;
  return false;
}

// A paragraph, heading, list item or table cell ends a sentence even without a full stop.
const BLOCK_END_RE = /<\/(?:p|li|h[1-6]|div|td|th|tr|blockquote|section|article|figcaption)>|<br\s*\/?>/gi;
const BREAK = '\u0001';
const SENTENCE_RE = new RegExp(`\\s*${BREAK}\\s*|(?<=[.!?][”"’)\\]]*)\\s+(?=[“"‘(]?[A-Z])`);
// A clause joined by ";" or ", while/whereas/but/unlike/compared with" is often about another show, so it is
// its own unit ("CATS closes Sunday, while Sunset Blvd. failed to recoup."). ":" is left alone: titles use it.
const CLAUSE_RE = /\s*;\s*|,\s+(?=(?:while|whereas|but|unlike|compared (?:with|to)|as did|as opposed to)\b)/i;
// Characters either side of the title, and from the start of the next sentence, searched for outcome language.
const OUTCOME_SPAN = 150;
// The next sentence counts only when it refers back to the show ("The show closed without recouping.").
const POINTS_BACK_RE = /^(?:(?:however|but|and|still|ultimately) )?(?:it|its|the (?:show|production|musical|play|revival|staging|run)|this (?:show|production|musical|play|revival))\b/;
// A missing announcement, partial distribution or weekly loss is not a final
// investor outcome. Check the same predicates on the report and its source.
const LOSS_RE = /\b(?:(?:did not|didn't|didnt|failed to|never) (?:fully )?recoup(?:ed)?|(?:closed|shuttered) without (?:fully )?recouping|(?:closed|shuttered) at a (?:total )?loss|lost (?:all (?:of )?)?(?:(?:its|their|the|original|entire) ){0,3}(?:investment|capitalization|capitalisation|capital))\b/;
const RECOUPED_RE = /\brecouped\b|\b(?:announced|reached|achieved|hit) (?:its )?recoupment\b/;
const OTHER_RUN_RE = /\b(?:(?:on|from|through|via) (?:a |its |the )?(?:tour|touring|licensing)|in london|its (?:national )?tour|tour (?:later|eventually|subsequently|did|has|had|never|failed))\b/;
// Inspect qualifiers before the statement, not "did not" within a direct
// loss or "will tour" afterwards. May also appears as a calendar month.
const UNCERTAIN_RE = /\b(?:not|no|never|[a-z]+n't|without|whether|if|yet to|expected to|on track to|hopes? to|aims? to|may(?= (?:have|be|not|still|yet)\b)|might|could|would|will|likely|projected|nearly|almost|partly|partially)\b.{0,55}$/;
const PARTIAL_RE = /\b(?:half|part of|portion of|fraction of|most of|some of|thirds?|quarters?)\b|\b(?:nearly|almost|less than|under|up to) (?:all\b|[\d ]+percent\b)/;
// "$4 million of its $10 million" is a distribution, not a declaration
// of full payback. Amounts and ratios still belong in the evidence.
const PART_AMOUNT_RE = /\brecouped (?:only )?[\d ]+(?:[mk]|million|thousand)? (?:out )?of (?:its |the )?\d/;
const INTERIM_RE = /\b(?:so far|to date|as of|(?:this|last|past|one|a) (?:week|month)|weekly costs?)\b/;

// Keep the percent sign and decimal information that title folding removes.
// This also leaves counts such as "recouped in 45 performances" alone.
function outcomeText(value) {
  return normalizeForMention(String(value ?? '').replace(/(\d+(?:\.\d+)?)\s*(?:%|per\s*cent\b)/gi,
    (_, n) => n.replace('.', ' point ') + ' percent'));
}

function outcomeInClause(t) {
  const run = t.split(/\b(?:and )?will (?:open|play|transfer|tour)\b/, 1)[0];
  if (nonBroadwayMarker(t) || OTHER_RUN_RE.test(run)) return 'indeterminate';
  if (PARTIAL_RE.test(t) || PART_AMOUNT_RE.test(t)) return 'indeterminate';
  const loss = LOSS_RE.exec(t);
  const statement = loss || RECOUPED_RE.exec(t);
  if (!statement || UNCERTAIN_RE.test(t.slice(0, statement.index))) return 'indeterminate';
  for (const m of t.matchAll(/\b(\d+(?: point \d+)?) percent\b/g)) {
    if (Number(m[1].replace(' point ', '.')) !== 100) return 'indeterminate';
  }
  if (!loss) return 'recouped';
  if (INTERIM_RE.test(t) || RECOUPED_RE.test(t.replace(LOSS_RE, ' '))) return 'indeterminate';
  return 'loss';
}

function reportedOutcome(value) {
  const t = outcomeText(value);
  if (t === 'loss') return 'loss';
  if (/\b(?:not found|unknown|unconfirmed|undisclosed)\b/.test(t)) return 'indeterminate';
  return outcomeInClause(t);
}
const claimsLoss = value => reportedOutcome(value) === 'loss';

/** The page's sentences and clauses, folded like the title forms (diacritics, apostrophes, "&"), so "The Who's Tommy" matches. */
const sentencesOf = (page) => pageText(String(page || '').replace(BLOCK_END_RE, m => `${m}${BREAK}`))
  .split(SENTENCE_RE).flatMap(sentence => sentence.split(CLAUSE_RE)).map(outcomeText).filter(Boolean);

/**
 * The text that states the claimed outcome next to a title form (buildShowTitleVariants, as whole words), or
 * null: the same sentence or clause, or the start of the next one when it refers back to the show. A fixed
 * character window was too loose: Variety's CATS: The Jellicle Ball closing story says "the show failed to
 * recoup" two sentences later about Sunset Blvd. "It" can still mean another show, so the caller reports the
 * matched text for the hand check.
 */
function outcomeNearTitle(wantsLoss, page, titles) {
  const sentences = sentencesOf(page);
  const res = titles.map(title => new RegExp(`(?<![a-z0-9])${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`));
  const wanted = wantsLoss ? 'loss' : 'recouped';
  for (let i = 0; i < sentences.length; i++) {
    const matches = res.map(re => sentences[i].search(re)).filter(at => at >= 0);
    if (!matches.length) continue;
    const next = (sentences[i + 1] || '').slice(0, OUTCOME_SPAN);
    const refersBack = POINTS_BACK_RE.test(next);
    const later = refersBack || POINTS_BACK_RE.test(next.replace(/^(?:later|subsequently) /, ''))
      ? outcomeInClause(next) : 'indeterminate';
    for (const n of matches) {
      const near = sentences[i].slice(Math.max(0, n - OUTCOME_SPAN), n + OUTCOME_SPAN);
      const here = outcomeInClause(near);
      // Opposite statements can describe different dates. Leave both for
      // manual review instead of accepting whichever one the report chose.
      if (here !== 'indeterminate' && later !== 'indeterminate' && here !== later) continue;
      if (here === wanted) return near;
      if (refersBack && later === wanted) return sentences[i].slice(-OUTCOME_SPAN) + ' | ' + next;
    }
  }
  return null;
}

/** One dollar figure from a report value ("up to 18000000", "$4.75 million"); null for ranges, bounds and prose. */
function parseMoney(value) {
  if (typeof value === 'number') return value;
  const v = String(value ?? '').trim().replace(HEDGE_RE, '');
  const m = v.match(/^\$?\s*(\d[\d,]*(?:\.\d+)?)\s*(million|m|billion|b|k|thousand)?$/i);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  const unit = (m[2] || '').toLowerCase();
  return n * (unit === 'million' || unit === 'm' ? 1e6 : unit === 'billion' || unit === 'b' ? 1e9 : unit === 'k' || unit === 'thousand' ? 1e3 : 1);
}

/** The claim with its field name mapped to the checked names, its money value parsed, and one source URL. */
function normalizeClaim(claim) {
  const field = FIELD_ALIASES[String(claim.field || '').trim().toLowerCase()] || claim.field;
  const url = Array.isArray(claim.source_url) ? claim.source_url.find(Boolean) : claim.source_url;
  const value = FIELD_KEYS[field] ? parseMoney(claim.value) : claim.value;
  return { ...claim, field, value, source_url: url || null, reportedValue: 'reportedValue' in claim ? claim.reportedValue : claim.value };
}

// A Form D names the issuing company, not the show, so a figure there is matched to the show by hand.

// A publisher masthead alone (e.g. Broadway News) cannot identify the run.
const headlines = (page) => [...String(page || '').matchAll(/<(title|h1)\b[^>]*>([\s\S]*?)<\/\1>/gi)]
  .map(m => decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    .replace(/^Broadway News(?:$|\s*[|·–—-]\s*)|\s*[|·–—-]\s*Broadway News$/i, '').trim());

/**
 * Pure. claim: {show, field, value, quote, source_url, source_date}; page: fetched HTML/text, or null when the
 * fetch failed; show: the shows.json record or null.
 * Returns {verdict, reason, trustedHost, quoteFound}. Verdicts:
 *   confirmed | sec-issuer | wrong-context | wrong-production | not-on-page | unreadable | no-source | unmatched-show | not-checkable.
 * Field names and hedged values ("up to $18 million") are normalized first (normalizeClaim).
 */
function classifyClaim(rawClaim, page, show) {
  const claim = rawClaim && normalizeClaim(rawClaim);
  if (!claim || !claim.source_url) return { verdict: 'no-source', reason: 'the report cites no page for this claim' };
  const trustedHost = isTrustedHost(claim.source_url);
  if (!show) return { verdict: 'unmatched-show', reason: `no show in shows.json matches "${claim.show}"`, trustedHost };
  const text = pageText(page);
  if (page == null || (text.length < MIN_ARTICLE_CHARS && !isSec(hostOf(claim.source_url)))) {
    return { verdict: 'unreadable', reason: page == null ? 'the page could not be fetched' : `the page returned only ${text.length} characters (paywall or block)`, trustedHost };
  }
  const titles = showTitleForms(show.title);
  const quoteFound = quoteOnPage(claim.quote, text);
  const base = { trustedHost, quoteFound };
  const field = FIELD_KEYS[claim.field];
  if (field) {
    if (typeof claim.value !== 'number' || !(claim.value > 0)) return { verdict: 'not-checkable', reason: `"${claim.reportedValue}" is not a single dollar figure`, ...base };
    const year = String(show.openingDate || show.previewsStartDate || '').slice(0, 4) || undefined;
    const hit = verifyFigure(claim.value, page, { titles, year, field });
    if (hit.found) return { verdict: 'confirmed', reason: 'figure stated next to the title', quote: hit.quote, ...base };
    // Say why it failed, so a re-ask can name the problem.
    // A Form D is filed a year or two before opening, so it is checked before the year rule calls it another production.
    const issuer = isSec(hostOf(claim.source_url)) ? secIssuer(page) : null;
    let formD = null;
    if (issuer && field === 'capitalization') {
      // Same rule as the apply path (sec-form-d-page.js): the filing's own amount, filed in the production's window,
      // by a company whose name names the show.
      formD = confirmFormD(claim.value, page, { url: claim.source_url, titleForms: titles, year });
      if (formD.found) return { verdict: 'confirmed', reason: `SEC Form D by ${issuer}`, quote: formD.quote, ...base };
    }
    if (verifyFigure(claim.value, page, { titles, field }).found) return { verdict: 'wrong-production', reason: `figure is next to the title but its year is not ${year} (another production?)`, ...base };
    // Only a filing that failed for want of a company-to-show link can still count; a partial raise or an
    // out-of-window filing cannot, whatever page names the company.
    if (issuer && (!formD || formD.unlinked) && verifyFigure(claim.value, page, { field }).found) return { verdict: 'sec-issuer', reason: `SEC filing states the figure for "${issuer}"; it counts once a cited page names that company next to the show`, issuer, ...base };
    if (verifyFigure(claim.value, page, { titles }).found) return { verdict: 'wrong-context', reason: `figure is next to the title but is not described as ${claim.field}`, ...base };
    if (verifyFigure(claim.value, page, {}).found) return { verdict: 'wrong-context', reason: 'figure is on the page but not next to this show (likely another show\'s number)', ...base };
    return { verdict: 'not-on-page', reason: 'the page does not state this figure', ...base };
  }
  if (claim.field === OUTCOME_FIELD) {
    const value = String(claim.value || '');
    const outcome = reportedOutcome(value);
    if (outcome === 'indeterminate') return { verdict: 'not-checkable', reason: 'the report does not state a definite Broadway outcome', ...base };
    const wantsLoss = outcome === 'loss';
    const dateMatch = value.match(/\b(\d{4}(?:-\d{2})?)\b/);
    const guard = checkRecoupmentProduction({ show, url: claim.source_url, recoupedDate: dateMatch ? dateMatch[1] : undefined, publishedDate: claim.source_date || undefined, headlines: headlines(page) });
    if (!guard.ok) return { verdict: 'wrong-production', reason: guard.reason, ...base };
    const matched = outcomeNearTitle(wantsLoss, page, buildShowTitleVariants(show.title));
    if (matched) return { verdict: 'confirmed', reason: `${wantsLoss ? 'loss' : 'recoupment'} language next to the title; read it: "${matched}"`, quote: matched, ...base };
    return { verdict: quoteFound ? 'wrong-context' : 'not-on-page', reason: `no ${wantsLoss ? 'loss' : 'recoupment'} language next to this show on the page`, ...base };
  }
  return { verdict: 'not-checkable', reason: `field "${claim.field}" has no automatic check`, ...base };
}

module.exports = { classifyClaim, claimsLoss, reportedOutcome, normalizeClaim, parseMoney, quoteOnPage, isTrustedHost, MIN_ARTICLE_CHARS };
