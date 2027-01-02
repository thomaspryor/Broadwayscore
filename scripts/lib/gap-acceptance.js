/**
 * gap-acceptance.js — the ONE gate every recovered review text passes before it
 * is written (BRO-7171 Stage 1, zero-gap recovery plan §2.4 / revised plan §4).
 *
 * Before this file there were three copies of the same quality gate:
 * processRecoveredText in browser-recovery-helpers.js (NYT, New Yorker, WaPo,
 * The Stage, The Times), a local copy in recover-wsj-browser.js, and
 * processRecovered in recover-serp-text.js. They had drifted: the WSJ and SERP
 * copies lacked the `-off-west-end` title-derivation fix, the SERP copy moved
 * the file's URL (updateFileUrlWithInvariant, which clears fullText and
 * scores and WRITES) and only then wrote the text, and none checked the
 * paywall/login page, the tier, the printed byline or the wrong-article screen
 * that safeWriteReview applies afterwards (a text that screen rejects lands
 * flagged wrongShow, i.e. the "recovery" hides a scored review).
 *
 * Two layers, so the decision is testable without disk:
 *   acceptRecoveredText(existing, candidate, ctx)  pure: no fs, no network.
 *   recoverReviewText({...})                        IO: lock, fresh read, gate,
 *       ONE write through safeWriteReview (three-way merged), provenance.
 *
 * Every refusal has a stable `code` (the Stage 2 ledger keys on it) and a human
 * `reason` that keeps the old phrases ("too short", "garbage", "not
 * mentioned", "not longer") the per-script stats buckets match on.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TIER_RANK = { invalid: 0, stub: 1, excerpt: 2, truncated: 3, complete: 4 };
const MIN_TEXT_CHARS = 300;
// BRO-9259: classifyReviewUrl reasons that also hold for a recovery candidate (see acceptCandidate).
const GAP_CANONICAL_REFUSALS = new Set(['ticketing-reseller', 'ticket-seller-product-page', 'show-hub']);
const MIN_MATERIAL_GAIN_CHARS = 100;
const MIN_MATERIAL_GAIN_FRAC = 0.03;
const EXCERPT_IDENTITY_MIN = 0.5;
// Stored partial text long enough to be a fingerprint of the article (not a pull quote).
const PRIOR_TEXT_IDENTITY_MIN_CHARS = 400;
const PRINT_IDENTITY_MIN_COVERAGE = 0.25;
const PRINT_IDENTITY_MIN_SHARED = 30;

/**
 * Distinct 5-word runs of `normPrior` found in `normPage`, and that as a
 * fraction of the prior's runs. No length precondition: excerptCoverage
 * returns 0 unless the page is 1.5x the excerpt, and a print text can be
 * nearly the whole review (BRO-7171: Nine Night, 2,647 print chars vs a
 * 2,665-char page). Pure.
 */
function sharedShingles(normPage, normPrior) {
  const grams = (t) => { const w = t.split(' ').filter(Boolean); const s = new Set(); for (let i = 0; i + 5 <= w.length; i++) s.add(w.slice(i, i + 5).join(' ')); return s; };
  const a = grams(normPage);
  const b = grams(normPrior);
  let n = 0;
  for (const g of b) if (a.has(g)) n++;
  return { shared: n, coverage: b.size ? n / b.size : 0 };
}

/**
 * BRO-8691: on a not-longer refusal, how much of the STORED text the copy holds
 * (share of its 5-word runs) and whether the copy itself is a teaser. The ledger
 * keeps both; gap-corroborated-complete closes a review whose independent copies
 * match it. Pure.
 */
function copyMatchEvidence(storedText, copyText, outletId = null) {
  // Evidence only: a failure here must never turn a refusal into a run error.
  try {
    const { normText } = require('./cloned-excerpt-guard');
    const { coverage } = sharedShingles(normText(String(copyText || '')), normText(String(storedText || '')));
    const CC = require('./gap-corroborated-complete');
    // storedHash of the text THIS decision judged (not a later re-read: a concurrent writer could pair A's coverage with B's hash).
    return { storedCoverage: Math.round(coverage * 1000) / 1000, storedHash: CC.storedHash(storedText), fetchedTeaser: CC.storedTextSignals(copyText, outletId).teaser.length > 0 };
  } catch {
    return {};
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text == null ? '' : text)).digest('hex');
}

/**
 * Show title as the slug implies it. "off-west-end" must be stripped before
 * the shorter "west-end", or 360-allstars-off-west-end-2026 becomes
 * "360 allstars off" and validateShowMentioned rejects a real review
 * (confirmed 2026-08-02; the WSJ and SERP copies never got this fix).
 */
function deriveShowTitle(showId) {
  return String(showId || '')
    .replace(/-\d{4}$/, '')
    .replace(/-(off-west-end|west-end|off-broadway|regional)$/, '')
    .replace(/-/g, ' ');
}

// Its own file so a light caller (published-star-capture, which the opening-night lane hash covers) does not
// load this module's graph (BRO-10032).
const { sectionRecordKind } = require('./section-record-kind');

/** cleanText + trailer strip + multi-show isolation. */
function cleanCandidateText(rawText, { url, showId, outletId }) {
  const { cleanText, stripTrailingJunk } = require('./text-cleaning');
  const { isolateMultiShowSectionForShowId, sectionCriticFor } = require('./multi-show-section-extract');
  const stageId = require('./trailer-signatures').saveStripOutletId(outletId);
  let text = stripTrailingJunk(cleanText(String(rawText || ''), stageId), stageId);
  const iso = isolateMultiShowSectionForShowId(url || '', text, showId);
  if (iso.action === 'refuse') return { refused: true };
  text = iso.text;
  // creditsSection: the text is one item of a wrap whose items each name a critic,
  // so criticName (null = Unknown) replaces the page byline for this text.
  const { creditsSection, criticName } = sectionCriticFor(url || '', iso, null);
  return { refused: false, text, creditsSection, criticName, isolated: iso.action === 'isolated' };
}

/** The byline identity proof should test: the section's own for an isolated Nine item, else the page's. */
function bylineForCleaned(cleaned, pageBylineValue) {
  return cleaned && cleaned.creditsSection ? (cleaned.criticName || null) : (pageBylineValue || null);
}

const { novelProseChars, novelProseVerdict, MIN_NOVEL_PROSE_CHARS, MIN_NOVEL_PROSE_FRAC } = require('./novel-prose');

function cleanedLength(text, outletId) {
  if (typeof text !== 'string' || !text) return 0;
  const { cleanText, stripTrailingJunk } = require('./text-cleaning');
  const stageId = require('./trailer-signatures').saveStripOutletId(outletId);
  return stripTrailingJunk(cleanText(text, stageId), stageId).length;
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; }
}

function surnameOf(criticName) {
  // Theatre Record scans join names ("AndrzejLukowski", "MichaelArditti":
  // ~228 files, 2026-11-10): split a run-together camel-case name first.
  const raw = String(criticName || '').split(/[,(]/)[0].trim();
  const name = /\s/.test(raw) ? raw : raw.replace(/([a-z]{2})([A-Z][a-z])/g, '$1 $2');
  const s = name.split(/\s+/).pop() || '';
  return s.length >= 3 ? s : '';
}

function stripMarks(t) {
  return String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

const OPEN_QUOTES = new Set(['"', '\u201c', '\u201e', '\u00ab', '\u2018']);

/**
 * BRO-9267: does the excerpt (normText form) occur in `text` ONLY right after an
 * opening quotation mark? Matches on the excerpt's first 8 words. False when the
 * excerpt is not found by its opening at all (coverage came from elsewhere). Pure.
 */
function excerptOnlyQuoted(text, normExcerpt) {
  const words = String(normExcerpt || '').split(' ').filter(Boolean).slice(0, 8);
  if (words.length < 4) return false;
  const raw = String(text || '');
  // normalized text with a map back to raw offsets (same folding as normText)
  let norm = '';
  const map = [];
  let lastSpace = true;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (/^[a-z0-9]+$/.test(c)) { for (const ch of c) { norm += ch; map.push(i); } lastSpace = false; }
    else if (!lastSpace) { norm += ' '; map.push(i); lastSpace = true; }
  }
  const needle = words.join(' ');
  let found = 0;
  let from = 0;
  for (;;) {
    const at = norm.indexOf(needle, from);
    if (at < 0) break;
    from = at + 1;
    if (at > 0 && norm[at - 1] !== ' ') continue; // mid-word
    found++;
    let j = map[at] - 1;
    while (j >= 0 && /[\s.\u2026[]/.test(raw[j])) j--; // skip spaces and a leading "..." / "["
    if (!(j >= 0 && OPEN_QUOTES.has(raw[j]))) return false;
  }
  return found > 0;
}

/** A credit that names no person: "Unknown", "Uncredited", "Staff", "The Times". */
function isGenericCritic(name) {
  const n = String(name || '').trim();
  if (!n || /^the\s/i.test(n)) return true;
  try { return require('./critic-display-name').isPlaceholderByline(n); } catch { return false; }
}

function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** Is `name` in `text` as a whole word (accents and case ignored; not "als" inside "musicals")? */
/** stripMarks plus curly/straight apostrophe folding (stored names are mostly "O'Toole", pages "O’Toole"). */
function foldName(t) { return stripMarks(t).replace(/[\u2018\u2019\u02bc`]/g, "'"); }

function nameWordIn(text, name) {
  const n = foldName(name).trim();
  if (!n) return false;
  return new RegExp(`(?<![a-z0-9])${escapeRe(n)}(?![a-z0-9])`).test(foldName(text));
}

// A byline that names a person: 2-4 capitalised words, no outlet/desk words.
const PERSON_BYLINE = /^[A-Z][\p{L}'’.-]+(?:\s+(?:[A-Z][\p{L}'’.-]+|de|da|del|van|von|le|la|di)){1,3}$/u;
const NON_PERSON_BYLINE = /\b(?:staff|desk|team|editors?|editorial|news|magazine|weekly|times|post|world|theat(?:er|re)|mania|guide|online|reviews?|media|press|daily|journal|tribune|herald|chronicle|out)\b/i;

// How far into the cleaned text an author credit may sit ("Review By Jonathan Marshall /
// September 14, 2024", "By Joe Dziemianowicz PUBLISHED: ..." after share-button chrome),
// and how close to the end a sign-off may sit ("-- Joe Dziemianowicz").
const AUTHOR_CREDIT_HEAD_CHARS = 2500;
const AUTHOR_SIGNOFF_TAIL_CHARS = 400;
const OTHER_BYLINE_CREDIT_CHARS = 400;

/**
 * BRO-9267: is the critic the AUTHOR of this page? The page's own byline, when it
 * has one, decides; otherwise a "By <name>" / "Review by <name>" credit near the
 * top or a sign-off near the end must carry the surname. A name the page only
 * quotes or mentions is not authorship. Pure.
 * @returns {{ok:boolean, via?:string, why?:string}}
 */
function criticAuthorship(text, surname, pageBylineValue) {
  // A desk credit ("Editorial Staff", migrated WhatsOnStage archive pages) names no person: no byline.
  const raw = pageBylineValue ? String(pageBylineValue).trim() : '';
  const byline = raw && !/^(?:editorial|staff|news|web|digital|admin|editor|team)\b|\b(?:staff|team|desk|editors?)$/i.test(raw) ? raw : '';
  if (byline && nameWordIn(byline, surname)) return { ok: true, via: `page byline "${byline}"` };
  // Only a byline that is clearly ANOTHER PERSON refuses outright; a publication name
  // ("Entertainment Weekly", "BroadwayWorld") or an odd extraction falls through to the text.
  // Checked only after the text credits below fail, so an outlet name the lists miss ("The Guardian",
  // "Rolling Stone") never blocks a page whose text credits the critic.
  const otherPerson = !!byline && PERSON_BYLINE.test(byline) && !NON_PERSON_BYLINE.test(byline);
  const s = String(text || '');
  const sur = escapeRe(foldName(surname));
  const head = foldName(s.slice(0, AUTHOR_CREDIT_HEAD_CHARS));
  // "by" (or "review by", "words by", "critic:") then up to four name words, the last one the surname.
  const credit = new RegExp(`(?<![a-z0-9])(?:by|critic|reviewer|author)\\s*[:\\-–—]?\\s*(?:[a-z][a-z.'’-]*\\s+){0,4}${sur}(?![a-z0-9])`);
  // Against a byline naming someone else, only a credit at the very top of the page counts:
  // a roundup can say "reviewed by <critic>" anywhere in its body.
  if (otherPerson) {
    if (credit.test(head.slice(0, OTHER_BYLINE_CREDIT_CHARS))) return { ok: true, via: 'author credit at the top (byline slot held another name)' };
    return { ok: false, why: `page byline "${byline}" is not the critic "${surname}"` };
  }
  if (credit.test(head)) return { ok: true, via: 'author credit in text' };
  // A bare name line ("Jesse Green" on its own line under the headline).
  const nameLine = new RegExp(`^(?:[a-z][a-z.'-]*\\s+){0,3}${sur}\\s*$`);
  if (s.slice(0, AUTHOR_CREDIT_HEAD_CHARS).split('\n').slice(0, 8).some((l) => nameLine.test(foldName(l).trim()))) return { ok: true, via: 'name line under the headline' };
  const tail = foldName(s.slice(-AUTHOR_SIGNOFF_TAIL_CHARS));
  // A credit at the foot ("By Time Out reader Camilla Summerfield, for our reader takeover issue")
  // or a contact line ("Don Aucoin can be reached at aucoin@globe.com").
  if (credit.test(tail)) return { ok: true, via: 'author credit at the foot' };
  if (new RegExp(`${sur}\\s+(?:can be reached|may be reached|can be contacted|is (?:the |a |our )?[a-z ]{0,30}(?:critic|reviewer|writer|editor))`).test(tail)) return { ok: true, via: 'contact line at the foot' };
  const signoff = new RegExp(`(?:^|\\n|[-–—]\\s*)(?:[a-z][a-z.'’-]*\\s+){0,3}${sur}\\s*$`);
  if (signoff.test(tail.trim())) return { ok: true, via: 'sign-off in text' };
  if (otherPerson) return { ok: false, why: `page byline "${byline}" is not the critic "${surname}"` };
  return { ok: false, why: `critic "${surname}" is named but not credited as the author (no byline, no "By ${surname}" credit)` };
}

/**
 * Identity proof for a text arriving at a NEW url (url rediscovery, mirror,
 * aggregator link). Either the review's own aggregator excerpt is in the text,
 * or the host is the outlet's own domain AND the critic is named AND no other
 * show owns the url AND an LLM verifier said yes. Nothing else proves that a
 * SERP hit is this critic's review of this show (task #947).
 */
function proveIdentity(existing, cleaned, newUrl, ctx) {
  const { excerptValues, excerptCoverage } = require('./cloned-excerpt-guard');
  let best = 0;
  let quoted = 0;
  for (const norm of excerptValues(existing).keys()) {
    const cov = excerptCoverage({ fullText: cleaned }, norm);
    // BRO-9267: a page that QUOTES the review ("The Broadway Blog review for Parade noted,
    // \"Startling in its freshness...\"") holds the excerpt too; a quotation is not the article.
    if (cov >= EXCERPT_IDENTITY_MIN && excerptOnlyQuoted(cleaned, norm)) { quoted = Math.max(quoted, cov); continue; }
    best = Math.max(best, cov);
  }
  if (best >= EXCERPT_IDENTITY_MIN) return { proven: true, via: `excerpt coverage ${best.toFixed(2)}` };
  const host = hostOf(newUrl);
  const domains = (ctx.outletDomains || []).map((d) => String(d).replace(/^www\./, '').toLowerCase());
  const onOutletDomain = !!host && domains.some((d) => host === d || host.endsWith(`.${d}`));
  const owners = (ctx.crossShowOwners || []).filter((o) => o && o.blocking !== false);
  // The print text we already hold (Theatre Record's archive: attribution
  // comes from the print page, never from a web url that could be wrong) is a
  // fingerprint of the article. Only on the outlet's own site with no other
  // show owning the url, and only with dozens of shared 5-word runs, so a
  // roundup quoting a line or a copy on another site cannot pass
  // (BRO-7171: 463 of the 780 no-url reviews hold Theatre Record text, and
  // Telegraph/Mail bodies never print the critic's name). Scans merge
  // neighbouring columns into the stored text, so a true match can sit under
  // half coverage (the real Telegraph "Julie" page: 0.41, 80 shared runs).
  // Because of that merge, the text alone cannot tell this critic's column
  // from the neighbouring critic's page (ship-check P0: a neighbour fixture
  // passed at 0.54), and sibling outlets share a domain (telegraph and
  // sunday-telegraph). So the page's OWN byline (JSON-LD/meta author) must
  // name the critic too; no byline, or another name, is not proof.
  const prior = String(existing.fullText || '');
  const surname = surnameOf(existing.criticName);
  const missing = [];
  if (existing.source === 'theatre-record' && prior.length >= PRIOR_TEXT_IDENTITY_MIN_CHARS && onOutletDomain && owners.length === 0) {
    const { normText } = require('./cloned-excerpt-guard');
    const { shared, coverage: cov } = sharedShingles(normText(cleaned), normText(prior));
    if (cov >= PRINT_IDENTITY_MIN_COVERAGE && shared >= PRINT_IDENTITY_MIN_SHARED) {
      const byline = ctx.pageByline ? String(ctx.pageByline) : '';
      if (surname && byline && nameWordIn(byline, surname)) {
        return { proven: true, via: `stored theatre-record text: ${shared} shared 5-word runs, coverage ${cov.toFixed(2)}; page byline "${byline}"` };
      }
      missing.push(byline ? `page byline "${byline}" is not ${existing.criticName || 'the critic'}` : 'print text matches but the page has no byline to confirm the critic');
    }
    best = Math.max(best, cov);
  }

  // BRO-9267: a whole-word match ("Als" was found inside other words of a Shirley Jones feature,
  // "Green" inside "Greenwich"), and the critic must be the page's AUTHOR, not a name the page
  // quotes: a weekly roundup quoting "senior editor Thom Geier" under "By Jason Clark", or a
  // reviews roundup greeting "Mark Kennedy, theater critic for the AP", named the critic too.
  // A generic credit ("Unknown", "Uncredited", "The Times") names no author to check: old rule.
  const generic = isGenericCritic(existing.criticName);
  const bylineNames = !!surname && !!ctx.pageByline && nameWordIn(String(ctx.pageByline), surname);
  const named = !!surname && (generic ? stripMarks(cleaned).includes(stripMarks(surname)) : (nameWordIn(cleaned, surname) || bylineNames));
  const author = !named ? { ok: false } : generic ? { ok: true, via: 'generic credit, not checked' } : criticAuthorship(cleaned, surname, ctx.pageByline);
  const llm = ctx.llmIdentityVerified === true;
  if (onOutletDomain && named && author.ok && owners.length === 0 && llm) {
    return { proven: true, via: `outlet domain + critic is the author (${author.via}) + no cross-show owner + LLM verified` };
  }
  if (quoted) missing.push(`the review's excerpt appears only inside quotation marks (coverage ${quoted.toFixed(2)}): the page quotes the review`);
  if (!onOutletDomain) missing.push(`host ${host || '(none)'} not an outlet domain`);
  if (!named) missing.push(surname ? `critic "${surname}" not in text` : 'no critic surname');
  else if (!author.ok) missing.push(author.why);
  if (owners.length) missing.push(`url owned by ${owners.map((o) => `${o.showId}/${o.file}`).join(', ')}`);
  if (!llm) missing.push('no LLM identity verdict');
  return { proven: false, via: null, missing, excerptCoverage: best };
}

/**
 * Outlets whose article body routinely never names the show because the name
 * lives only in the headline. The Stage: the BRO-7171 pilot extracted 16 full
 * logged-in reviews whose body omits the title ("Powerful and precise revival
 * of Peter Shaffer's equine psychodrama ...") while the h1 reads "Equus review
 * at the Menier Chocolate Factory, London".
 */
// BRO-7569: The Times' reviews often never print the title in the body ("the show"); the headline
// ("High Society review — ...") does. Unlike The Stage (whose /reviews/ section is all reviews) the Times
// also runs features about the same show, so its headline must say "review" as well as name the show.
const HEADLINE_IDENTITY_OUTLETS = new Set(['thestage', 'times-uk', 'sunday-times']);
const HEADLINE_NEEDS_REVIEW_WORD = new Set(['times-uk', 'sunday-times']);

/** The page's own author credit (reviewer line, JSON-LD, meta, byline markup), or null. */
function pageByline(html, outletId) {
  if (!html || typeof html !== 'string') return null;
  try { return require('./byline-extraction').extractByline(html, { outletId }) || null; } catch { return null; }
}

/** The page's own publish date (JSON-LD, meta, dateline; never the url), or null. */
function pagePublishDate(html, url) {
  if (!html || typeof html !== 'string') return null;
  try { return require('./html-publish-date').extractPublishDateFromHtml(html, url) || null; } catch { return null; }
}

// A page published this long after a closed show's last night reviews a later
// production (BRO-7171 ramp: a 2022 Daniel Craig "Macbeth" review matched the
// mis-filed macbeth-1982 record; a 2016 EW review matched robber-bridegroom-1976).
const DAYS_IMPLAUSIBLE_AFTER_CLOSING = 365;

/**
 * Is the page's own date plausible for this production? Before: the shared
 * 180-day rule (priorRuns/tour legs honoured). After: more than a year past a
 * closed show's closing date. Pure.
 * @returns {string|null} refusal reason, or null when plausible/unknown
 */
function pageDateRefusal(pageDate, existing, show) {
  if (!pageDate || !show) return null;
  const { evaluateDatePlausibility, parsePlausibilityDate } = require('./date-plausibility');
  const before = evaluateDatePlausibility({ review: { ...existing, publishDate: pageDate, dateSource: 'html-page' }, show });
  if (before.implausible) return `page dated ${pageDate}, ${before.daysBefore}d before the show's earliest date ${before.earliestDate}`;
  const pub = parsePlausibilityDate(pageDate);
  const closed = show.closingDate ? parsePlausibilityDate(show.closingDate) : null;
  if (pub && closed && !(show.status && /^(open|previews)$/i.test(show.status))) {
    const daysAfter = Math.round((pub.getTime() - closed.getTime()) / 86400000);
    const { isWithinPriorRun, isWithinTourLeg } = require('./wrong-production-autoclear');
    if (daysAfter > DAYS_IMPLAUSIBLE_AFTER_CLOSING && !isWithinPriorRun(pub, show.priorRuns) && !isWithinTourLeg(pub, show.tourLegs)) {
      return `page dated ${pageDate}, ${daysAfter}d after the show closed ${show.closingDate}`;
    }
  }
  // BRO-9267: reviews publish at opening night. A page dated over a month before it is a preview
  // feature ("It's a vine start for 'Tarzan'", 45d before; "Sienna Miller makes Broadway debut",
  // 33d before), unless the date falls in a declared prior run or tour leg. Day precision only
  // ("2015-07" says nothing about which day). 27 of 52,089 dated live reviews are this early.
  const opened = show.openingDate ? parsePlausibilityDate(show.openingDate) : null;
  if (pub && opened && /\d{4}-\d{2}-\d{2}|\b\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]{3,}|[A-Za-z]{3,}\.?\s+\d{1,2},?\s+\d{4}/.test(String(pageDate))) {
    const daysEarly = Math.round((opened.getTime() - pub.getTime()) / 86400000);
    const { isWithinPriorRun, isWithinTourLeg } = require('./wrong-production-autoclear');
    if (daysEarly > DAYS_IMPLAUSIBLE_BEFORE_OPENING && !isWithinPriorRun(pub, show.priorRuns) && !isWithinTourLeg(pub, show.tourLegs)) {
      return `page dated ${pageDate}, ${daysEarly}d before opening night ${show.openingDate} (a preview feature, not the review)`;
    }
  }
  return null;
}

const DAYS_IMPLAUSIBLE_BEFORE_OPENING = 30;

// BRO-9267: headlines that are always news or a third-party roundup, never a critic's review
// (0 of 55,791 live review urls carry one without also saying "review"). Kept narrow on purpose:
// "makes Broadway debut", "the week in theatre" and "review roundup" head real review columns.
const NEWS_HEADLINE = /(?<![a-z])(?:run extends|extends (?:its |their )?(?:run|engagement)|(?:the )?reviews? (?:are|is) in|what (?:the )?critics (?:are saying|said|think))(?![a-z])/i;

/** Does this headline (or text opening) read as news / a roundup of others' reviews? Pure. */
function newsHeadline(headline) {
  const h = String(headline || '');
  if (!NEWS_HEADLINE.test(h)) return false;
  return !/(?<![a-z])reviews?(?![a-z])/i.test(h.replace(new RegExp(NEWS_HEADLINE.source, 'gi'), ' '));
}

/** The page's own headline: og:title, else the first <h1>. Never the url. */
function pageHeadline(html) {
  if (!html || typeof html !== 'string') return null;
  const decode = (s) => String(s).replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#0?39;|&rsquo;|&#8217;/g, "'")
    .replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  // The closing quote must match the opening one: "Peter Shaffer's Equus" is one title.
  const og = /<meta[^>]+property=["']og:title["'][^>]*content=(["'])((?:(?!\1).)+)\1/i.exec(html)
    || /<meta[^>]+content=(["'])((?:(?!\1).)+)\1[^>]*property=["']og:title["']/i.exec(html);
  if (og && decode(og[2])) return decode(og[2]);
  const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  return h1 && decode(h1[1]) ? decode(h1[1]) : null;
}

/**
 * Headline identity (BRO-7171 Stage 2b, owner-delegated decision 2026-11-09).
 * For HEADLINE_IDENTITY_OUTLETS only, a body that never names the show may
 * pass the show-mentioned check when the fetched page's OWN headline names it.
 *
 * Why this is not the BRO-5395 rollback again: that change counted a title in
 * the review's URL plus a nearby date, and the corpus audit found
 * other-production reviews it would admit. This is page evidence: the
 * headline comes from the HTML we fetched (og:title / h1), never the slug.
 * Matching uses title-match.normalizeTitle on both sides as a whole-phrase
 * match (no loose substring), and the generic-title gate still applies: a
 * generic or ambiguous one-word title must also find its venue / cast /
 * creative / year in the headline. A generic title can alternatively use
 * strong venue and cast evidence in the body. The wrong-article, byline, date and
 * identity checks after this one are unchanged.
 * @returns {{ok:boolean, why?:string}}
 */
function bodyVenueIdentity(show, body) {
  const normalize = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const venue = normalize(show.venue || show.theater).replace(/^the /, '');
  // Single-word houses and names are too ambiguous in ordinary prose.
  const meaningful = venue.split(' ').filter(w => w && !['theatre', 'theater', 'the', 'house', 'hall', 'centre', 'center'].includes(w));
  if (meaningful.length < 2) return false;
  const text = normalize(body);
  const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A seated audience at the named house is stronger than a passing mention.
  const occupied = String(body || '').split(/[.!?\n]/).some(sentence => {
    const normalized = normalize(sentence);
    return !/\b(?:unlike|previously|previous|formerly|instead|compared|rather|another|other)\b/.test(normalized)
      && new RegExp(`\\b(?:in|at) (?:the )?${escape(venue)} (?:stalls|auditorium|audience)\\b`).test(normalized);
  });
  if (!occupied) return false;
  return (show.cast || []).some(c => {
    const name = normalize(typeof c === 'string' ? c : c && c.name);
    return name.split(' ').filter(Boolean).length >= 2 && (` ${text} `).includes(` ${name} `);
  });
}

function headlineIdentity({ outletId, headline, show, showTitle, body }) {
  if (!HEADLINE_IDENTITY_OUTLETS.has(outletId)) return { ok: false };
  if (!headline) return { ok: false, why: 'none on page' };
  const { normalizeTitle } = require('./title-match');
  const titles = [...new Set([showTitle, show && show.title].filter(Boolean))];
  // normalizeTitle drops bracketed text, and The Stage brackets part of some
  // titles ("Tartuffe (Remixed)"), so also read the headline with brackets unwrapped.
  const forms = [...new Set([headline, String(headline).replace(/[()[\]]/g, ' ')].map((x) => ` ${normalizeTitle(x)} `))];
  const { numericTitleHits, isNumericTitle } = require('./show-title-variants');
  // A 1-3 digit title ("44") is named only when printed as a title (BRO-8100).
  const named = titles.some((t) => { if (isNumericTitle(t)) { const h = numericTitleHits(headline, t); return h.musical + h.quoted > 0; } const n = normalizeTitle(t); return n.length >= 3 && forms.some((h) => h.includes(` ${n} `)); });
  if (!named) return { ok: false, why: `"${String(headline).slice(0, 80)}" does not name the show` };
  if (HEADLINE_NEEDS_REVIEW_WORD.has(outletId) && !/\breview\b/i.test(headline)) return { ok: false, why: `"${String(headline).slice(0, 80)}" names the show but is not headed as a review` };
  if (show) {
    const g = require('./generic-title-matching').checkGenericTitleCandidate({ show, candidate: { title: headline } });
    if (!g.ok) {
      if (g.reason === 'generic-title-uncorroborated' && bodyVenueIdentity(show, body)) return { ok: true, bodyCorroborated: true };
      return { ok: false, why: g.reason };
    }
  }
  return { ok: true };
}

/**
 * Pure acceptance decision.
 *
 * @param {object} existing  the on-disk review record (fresh read)
 * @param {{rawText: string, url?: string, headline?: string}} candidate  text from the fetch; url
 *   is where it came from (defaults to existing.url = no URL change)
 * @param {object} ctx
 * @param {string} ctx.showId
 * @param {object|null} [ctx.show]        shows.json entry (date + wrong-article checks no-op without it)
 * @param {string[]} [ctx.knownCritics]   the outlet's known critics (printed-byline check)
 * @param {boolean} [ctx.blocklisted]     candidate url is in the show's _blocklist.json
 * @param {string|null} [ctx.urlChangeRefusal]  reason from urlChangeRefusal() when the url moves
 * @param {string[]} [ctx.outletDomains]  domains of the outlet (identity proof)
 * @param {Array}   [ctx.crossShowOwners] findCrossShowOwners(newUrl) result
 * @param {boolean} [ctx.llmIdentityVerified]
 * @returns {{accept: boolean, code: string, reason: string, cleanedText?: string,
 *   newTier?: string, priorTier?: string|null, urlChanged: boolean, identity?: object}}
 */
function acceptRecoveredText(existing, candidate, ctx = {}) {
  // Verdicts judged on the saved error page this text would replace say
  // nothing about the candidate: judge it as the record will be once the write
  // voids them (BRO-7171 item a). The caller's object is never mutated.
  const EPV = require('./error-page-verdict');
  if (EPV.isVoidableVerdictOnly(existing)) {
    existing = JSON.parse(JSON.stringify(existing));
    EPV.voidErrorPageVerdicts(existing);
  }
  const showId = ctx.showId || existing.showId;
  const newUrl = candidate.url || existing.url || '';
  const urlChanged = !!candidate.url && !!existing.url
    ? require('./url-change-invariant').urlCanonicallyChanged(existing.url, candidate.url)
    : (!!candidate.url && !existing.url);
  const refuse = (code, reason, extra = {}) => ({ accept: false, code, reason, urlChanged, ...extra });

  // 1. Records a person or a verdict owns are never overwritten by recovery.
  if (existing._locked === true) return refuse('locked', 'file is _locked');
  if (existing.manualContentTier) return refuse('manual_tier', `manualContentTier=${existing.manualContentTier} set by a person`);
  if (require('./incomplete-reason').isManuallyVerifiedAfterFetch(existing)) {
    return refuse('manually_verified', 'manually verified after the last fetch');
  }
  // duplicateOf is NOT here: the old gates recovered text onto duplicate rows
  // (dry-run 2026-11-08: 5 of 7 Stage recoveries were `unknown` duplicates) and
  // the rebuild folds them; refusing would change behaviour for no safety gain.
  if (existing.wrongShow || existing.wrongProduction) {
    return refuse('excluded_record', 'record is flagged wrongShow/wrongProduction');
  }
  // BRO-8292: a multi-show split parent/child holds its own SECTION on purpose. Recovering
  // the page puts the whole multi-show article back under split markers with no fan-out
  // to re-trim it (Plaza Suite, All the World's a Stage), and the next rescore scores
  // every show's text as this one. collect-review-texts force: refetches re-run the split.
  {
    const section = sectionRecordKind(existing);
    if (section === 'multi_show_split') return refuse('multi_show_split', 'multi-show split record: its short text is its own section, not a gap');
    if (section === 'column_section') return refuse('column_section', 'critic-column section record: its short text is its own section of a multi-show column, not a gap');
    if (section === 'trimmed_section') return refuse('trimmed_section', 'text was trimmed on purpose (deliberate-trim marker): shorter than the page by design, not a gap');
  }
  if (ctx.blocklisted) return refuse('blocklisted', `url is in ${showId}/_blocklist.json`);
  // BRO-7569: an interview / opinion / lifestyle / shop page is not the review, whatever it says about the show.
  {
    const nr = require('./serp-non-review-url');
    if (newUrl && (nr.isNonReviewUrl(newUrl) || nr.isNonReviewSectionUrl(newUrl))) return refuse('non_review_url', `url is not a review page: ${newUrl}`);
    // BRO-9259: the canonical classifier's ticket-seller and show-hub rules (0 hits on the 52,853
    // live review urls). Its other rules are built for links inside aggregator articles and refuse
    // real reviews here (wnyc.org, BroadwayWorld article urls), so only these reasons are used.
    if (newUrl) {
      const npat = require('./non-review-url-patterns');
      const v = npat.classifyReviewUrl(newUrl);
      if (!v.ok && GAP_CANONICAL_REFUSALS.has(v.reason)) return refuse('non_review_url', `url is not a review page (${v.reason}): ${newUrl}`);
      if (npat.isBwwShowHubUrl(newUrl)) return refuse('non_review_url', `url is a BroadwayWorld show page, not a review: ${newUrl}`);
    }
  }

  // 2. Clean exactly once, the same way for every route.
  const cleaned = cleanCandidateText(candidate.rawText, { url: newUrl, showId, outletId: existing.outletId });
  if (cleaned.refused) return refuse('multi_show_no_section', 'multi-show post: no unique section for this show');
  const text = cleaned.text;
  if (text.length < MIN_TEXT_CHARS) return refuse('too_short', `too short after cleaning (${text.length})`);
  // BRO-7963: a feature interview at a url the shape check cannot refuse (Times culture/tv-radio also
  // holds real reviews) is caught by its prose: the Sunday Times Ian McKellen interview was accepted
  // as a 12,877-char complete review of An Ark.
  {
    const sig = require('./serp-non-review-url').interviewTextSignals(text);
    const humanSaysReview = (existing.isNonReview === false && !existing.nonReviewSelfHealed) || existing.nonReviewManualClear === true;
    if (sig.interview && !humanSaysReview) return refuse('non_review_text', `text reads as an interview/feature, not a review (${sig.markers.join(', ')})`);
    // BRO-8647: a news story / preview feature (lawsuit, closing-night crew piece, rehearsal) has no critic voice.
    const news = require('./serp-non-review-url').newsFeatureTextSignals(text, newUrl);
    if (news.news && !humanSaysReview) return refuse('non_review_text', `text reads as a news story/feature, not a review (${news.reporting} reporting terms, ${news.evaluativePer1k.toFixed(2)} evaluative terms per 1k chars)`);
  }

  // 3. Not a paywall / login / cookie wall / error page.
  const { isGarbageContent, validateShowMentioned, classifyContentTier } = require('./content-quality');
  const garbage = isGarbageContent(text);
  if (garbage.isGarbage) return refuse('garbage', `garbage content: ${garbage.reason}`);
  const wall = require('./paywall-detector').detectHardPaywall(text, newUrl);
  if (wall.detected) return refuse('paywall', `garbage content: paywall/login page (${wall.marker})`);

  // 4. Strictly longer than what is stored, both cleaned the same way.
  const priorLen = cleanedLength(existing.fullText, existing.outletId);
  if (priorLen >= text.length) {
    return refuse('not_longer', `not longer than existing (${priorLen} >= ${text.length})`, copyMatchEvidence(existing.fullText, text, existing.outletId));
  }

  // 5. Identity: show named, not a different article, byline not contradicted,
  //    date plausible for this production.
  // The shows.json title, not the slug: the slug gives "life of pi tour",
  // "n a" (N/A) and "44" (44 - The Obama Musical), which no review prints, so
  // every tour / punctuated title was refused show_not_mentioned (Stage 4
  // WaPo live batch 2026-11-09: 6 of 20). The slug form is only the fallback.
  const showTitle = (ctx.show && ctx.show.title) || deriveShowTitle(showId);
  let identityHeadline = null;
  if (!validateShowMentioned(text, showTitle, showId).valid) {
    const hl = headlineIdentity({ outletId: existing.outletId, headline: candidate.headline, show: ctx.show, showTitle, body: text });
    if (!hl.ok) return refuse('show_not_mentioned', `show not mentioned: "${showTitle}"${hl.why ? ` (headline: ${hl.why})` : ''}`);
    const late = hl.bodyCorroborated && pageDateRefusal(candidate.pageDate, existing, ctx.show);
    if (late) return refuse('date_implausible', `date implausible: ${late} (likely another production)`);
    identityHeadline = String(candidate.headline).trim();
  }
  if (ctx.show) {
    const v = require('./wrong-article-screen').screenWrongArticle(text, ctx.show);
    // Same predicate safeWriteReview's BRO-4383 guard stamps wrongShow on.
    if (v.applicable && !v.sparseIdentity && v.suspect && v.titleMentions === 0) {
      return refuse('wrong_article', `wrong article: never names "${ctx.show.title}" and no cast/creative/venue evidence`);
    }
  }
  if (Array.isArray(ctx.knownCritics) && ctx.knownCritics.length) {
    const hit = require('./printed-byline-conflict').findPrintedBylineConflict({
      criticName: existing.criticName, fullText: text, knownCritics: ctx.knownCritics,
    });
    if (hit) return refuse('byline_conflict', `byline conflict: text is printed by ${hit.printedName}, file credits ${existing.criticName}`);
  }
  if (ctx.show && existing.publishDate) {
    const verdict = require('./date-plausibility').evaluateDatePlausibility({ review: existing, show: ctx.show });
    if (verdict.implausible) {
      return refuse('date_implausible', `date implausible: publishDate ${existing.publishDate} is ${verdict.daysBefore}d before earliest show date ${verdict.earliestDate} (likely wrong production — declare priorRuns if this is a legitimate earlier run)`);
    }
  }

  // 6. A new url must not be refused by the url-change rules and must be
  //    proven to be this review.
  let identity;
  if (urlChanged) {
    if (ctx.urlChangeRefusal) return refuse('url_change_refused', `url change refused: ${ctx.urlChangeRefusal}`);
    // The new page's own date must fit this production (a mis-filed record
    // must not pull in a later revival's review).
    const late = pageDateRefusal(candidate.pageDate, existing, ctx.show);
    if (late) return refuse('date_implausible', `date implausible: ${late} (likely another production)`);
    // BRO-9267: the page's own headline (else the opening of its text) must not be news or a roundup.
    const head = candidate.headline || text.slice(0, 200);
    if (newsHeadline(head)) return refuse('non_review_text', `page is news / a roundup, not the review: "${String(head).slice(0, 100)}"`);
    identity = proveIdentity(existing, text, newUrl, { ...ctx, pageByline: bylineForCleaned(cleaned, candidate.pageByline) });
    if (!identity.proven) return refuse('identity_unproven', `identity unproven for new url: ${identity.missing.join('; ')}`, { identity });
  } else if (existing.fabricatedEntry === true) {
    // The stored url and critic of an invented row were an LLM's guess: a
    // page at that url (a Wayback capture, a live page) proves nothing until
    // the same identity rule as a new url passes; the accept clears the flag.
    identity = proveIdentity(existing, text, newUrl, { ...ctx, pageByline: bylineForCleaned(cleaned, candidate.pageByline) });
    if (!identity.proven) return refuse('identity_unproven', `identity unproven at the invented stored url: ${identity.missing.join('; ')}`, { identity });
  }

  // 7. Tier: never invalid, never a downgrade.
  const priorTier = existing.contentTier || null;
  const tierResult = classifyContentTier({ ...existing, fullText: text, url: newUrl });
  const newTier = tierResult.contentTier || tierResult.tier;
  if (newTier === 'invalid') return refuse('tier_invalid', `garbage content: classifies invalid (${tierResult.tierReason || tierResult.reason || ''})`.trim());
  if (priorTier && TIER_RANK[priorTier] !== undefined && TIER_RANK[newTier] < TIER_RANK[priorTier]) {
    return refuse('tier_downgrade', `tier downgrade ${priorTier} -> ${newTier}`);
  }
  // 8. Material gain (BRO-7171 Stage 3, first nightly: 12 of 60 accepts gained
  //    under 50 chars, e.g. 2487 -> 2489 bytes, still truncated). A same-tier
  //    re-fetch that adds a few characters recovers nothing: it would burn the
  //    nightly ceiling and be reported to the owner as a recovered review.
  const tierUp = !priorTier || TIER_RANK[priorTier] === undefined || TIER_RANK[newTier] > TIER_RANK[priorTier];
  // A record with no url that gets its first, identity-proven url gains the
  // url itself (the review's NO_URL gap closes, and clean web text replaces an
  // OCR scan), so the text-gain bars do not apply. BRO-7171: Theatre Record
  // often prints nearly the whole Telegraph review (Nine Night +19 chars,
  // Strictly Ballroom +49), and those real links were being refused.
  const firstUrl = !existing.url && !!candidate.url && !!identity && identity.proven === true;
  if (firstUrl) {
    return {
      accept: true, code: 'accepted', reason: `accepted: first url for a no-url record (${identity.via})`, cleanedText: text,
      newTier, newTierReason: tierResult.tierReason || tierResult.reason || null, priorTier, urlChanged, identity, identityHeadline,
    };
  }
  const minGain = Math.max(MIN_MATERIAL_GAIN_CHARS, Math.ceil(priorLen * MIN_MATERIAL_GAIN_FRAC));
  if (priorLen > 0 && !tierUp && text.length - priorLen < minGain) {
    return refuse('not_materially_longer', `not materially longer than existing (+${text.length - priorLen} chars, need ${minGain} or a better tier)`, copyMatchEvidence(existing.fullText, text, existing.outletId));
  }
  // 9. The gain must be new prose, not page chrome (Stage 4). A tier-up is no
  //    exemption: chrome that ends in a full stop (a cookie banner, a booking
  //    line) flips truncated -> complete. Ship-check audit 2026-11-09: all 16
  //    tier-up accepts under this bar were chrome or a repeated review.
  if (priorLen > 0) {
    const v = novelProseVerdict(existing.fullText, text);
    if (!v.ok) {
      return refuse('not_materially_longer', `no material new prose (${v.novel} chars of new prose, need ${v.need}); the gain is page chrome`, copyMatchEvidence(existing.fullText, text, existing.outletId));
    }
  }

  return {
    accept: true,
    code: 'accepted',
    reason: urlChanged ? `accepted at new url (${identity.via})` : 'accepted',
    cleanedText: text,
    newTier,
    newTierReason: tierResult.tierReason || tierResult.reason || null,
    priorTier,
    urlChanged,
    identity,
    identityHeadline,
  };
}

/**
 * Did the write actually land the recovery? Pure: compares the record read
 * back from disk with what the gate accepted.
 * @param {object} landed  record on disk after the write
 * @param {{text: string, url: string}} expected
 * @param {{autoFlaggedWrongProduction?: boolean}} [writeResult]
 * @returns {{ok: boolean, why?: string}}
 */
function landedAsRecovered(landed, expected, writeResult = {}) {
  if (writeResult.autoFlaggedWrongProduction) return { ok: false, why: 'safeWriteReview auto-flagged wrongProduction' };
  if (!landed) return { ok: false, why: 'record unreadable after write' };
  if (landed.wrongShow || landed.wrongProduction) return { ok: false, why: 'the record was flagged wrongShow/wrongProduction' };
  if (landed.fullText !== expected.text) return { ok: false, why: 'fullText on disk is not the accepted text (rolled back)' };
  if (expected.url && landed.url !== expected.url) return { ok: false, why: `url on disk is ${landed.url}, not ${expected.url} (url change refused)` };
  return { ok: true };
}

/**
 * BRO-7986: a url the write guard keeps for the move to candidateUrl (human
 * pin, manual override, lock, or an auto pin the guard's flip-flop rule does
 * not lift). A move onto such a url ends write_rolled_back with the text
 * written under the old url and move fields stamped for a move that never
 * happened, so it is decided before the write.
 */
function pinnedUrl(existing, candidateUrl) {
  if (!existing || !existing.url) return false;
  if (existing._locked === true || existing.urlManualOverride === true) return true;
  if (existing.urlVerified !== true) return false;
  // An auto pin yields where the guard lets it (malformed or non-review pinned
  // url -> a well-formed same-host article): keep that move on the normal path.
  if (existing.urlVerifiedAuto === true && candidateUrl
    && require('./review-write-guard')._flipFlopShouldTakeIncoming(existing.url, candidateUrl, existing)) return false;
  return true;
}

// A path that is a script (index.php?p=1) needs its query to name the article.
const SCRIPT_PATH_RE = /\.(php|aspx?|jsp|cfm|cgi)$/i;

/**
 * Same article at a cosmetically different address: scheme, "www.", case, a
 * trailing slash, a ".html"/".htm" suffix, fragment, and the query when the
 * path itself names the article (dead-outlaw-2025 Vulture: the pinned url and
 * the same url + ".html"; wsj "?mod=googlenewsfeed"). A script path keeps its
 * raw query, and any path keeps its article-id params (review?id=1 is not
 * review?id=2: review-url-clusters ARTICLE_ID_QUERY_KEY, BRO-2274); the site
 * root never matches. Nothing is percent-decoded (a
 * decoded "%26" must not collide with "&"). This only decides WHERE the text
 * is stored: the page actually fetched still passes the full gate (identity,
 * date, blocklist). Pure.
 */
function isTrivialUrlVariant(a, b) {
  const key = (u) => {
    try {
      const x = new URL(String(u));
      const host = x.hostname.toLowerCase().replace(/^www\./, '');
      const p = x.pathname.replace(/\/+$/, '').replace(/\.html?$/i, '').toLowerCase();
      if (!p) return null;
      if (SCRIPT_PATH_RE.test(p)) return `${host}${p}${x.search}`;
      const { ARTICLE_ID_QUERY_KEY } = require('./review-url-clusters');
      const ids = x.search.slice(1).split('&').filter((kv) => kv && ARTICLE_ID_QUERY_KEY.test(kv.split('=')[0])).sort();
      return ids.length ? `${host}${p}?${ids.join('&')}` : `${host}${p}`;
    } catch { return null; }
  };
  const ka = key(a);
  return !!ka && ka === key(b);
}

/**
 * What a recovery may do with a pinned record's url, decided before the write.
 * keepPinned: the fetched page is a trivial variant of the pinned url, so the
 * text is stored under the pinned url with no move (the fetched url is still
 * the one the gate checks). refusal: any other url; the guard would refuse the
 * move, so nothing is written ('url_pinned', non-evidence: the page may well
 * be this review, the record just cannot take its url).
 * @returns {{keepPinned: boolean, refusal: string|null}}
 */
function pinnedUrlRoute(existing, candidateUrl) {
  const none = { keepPinned: false, refusal: null };
  if (!candidateUrl || !pinnedUrl(existing, candidateUrl)) return none;
  if (!require('./url-change-invariant').urlCanonicallyChanged(existing.url, candidateUrl)) return none;
  if (isTrivialUrlVariant(existing.url, candidateUrl)) return { keepPinned: true, refusal: null };
  return { keepPinned: false, refusal: 'url_pinned' };
}

/**
 * The LLM identity proof the gate accepts for a url move: content-verifier's
 * verifyContent() said valid with high confidence, from a model (not the
 * heuristic fallback), and flagged nothing.
 * @param {object|null} v  verifyContent() result
 * @returns {boolean}
 */
function llmIdentityVerdict(v) {
  if (!v || v.isValid !== true || v.confidence !== 'high') return false;
  if (v.wrongArticle || v.wrongProduction || v.isFilmTv) return false;
  return !!v.verifiedBy && !/^(heuristic|skip)/.test(String(v.verifiedBy));
}

// ── IO layer ────────────────────────────────────────────────────────────────

let _showsCache = null;
function getShowById(showId, showsPath) {
  if (!_showsCache || _showsCache.path !== showsPath) {
    const byId = new Map();
    try {
      const parsed = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
      for (const s of (Array.isArray(parsed) ? parsed : (parsed.shows || []))) if (s && s.id) byId.set(s.id, s);
    } catch { /* checks needing the show no-op */ }
    _showsCache = { path: showsPath, byId };
  }
  return _showsCache.byId.get(showId) || null;
}

function defaultShowsPath() {
  return require('./shows-json-path').showsJsonPath({ homeFallback: true });
}

let _knownIndex = null;
function knownCriticsFor(outletId) {
  if (!_knownIndex) {
    const { buildKnownCriticsIndex } = require('./printed-byline-conflict');
    let registry = null;
    for (const p of [path.join(__dirname, '..', '..', 'data', 'outlet-registry.json'),
      path.join(require('os').homedir(), 'Broadwayscore', 'data', 'outlet-registry.json')]) {
      try { registry = JSON.parse(fs.readFileSync(p, 'utf8')); break; } catch { /* next */ }
    }
    _knownIndex = buildKnownCriticsIndex(registry);
  }
  return require('./printed-byline-conflict').knownCriticsForOutlet(_knownIndex, outletId);
}

function outletDomainsFor(outletId) {
  try {
    const { OUTLET_DOMAINS, REGISTRY_DOMAIN_ALIASES } = require('./url-discovery');
    const d = OUTLET_DOMAINS[outletId];
    if (!d) return [];
    return [d, ...((REGISTRY_DOMAIN_ALIASES && REGISTRY_DOMAIN_ALIASES[d]) || [])];
  } catch { return []; }
}

/**
 * Everything acceptRecoveredText needs from disk, for one file + candidate.
 * @param {string} filePath
 * @param {object} existing
 * @param {string} candidateUrl
 * @param {{showsPath?: string, reviewTextsDir?: string, llmIdentityVerified?: boolean}} [opts]
 */
function buildAcceptanceContext(filePath, existing, candidateUrl, opts = {}) {
  const showDir = path.dirname(filePath);
  // Folder wins, same as rebuild-all-reviews (BRO-7996): a stale showId field must not pick the wrong show.
  const showId = path.basename(showDir) || existing.showId;
  const outletId = existing.outletId || path.basename(filePath).split('--')[0];
  const ctx = {
    showId,
    show: getShowById(showId, opts.showsPath || defaultShowsPath()),
    knownCritics: knownCriticsFor(outletId),
    llmIdentityVerified: opts.llmIdentityVerified === true,
  };
  const url = candidateUrl || existing.url;
  if (url) {
    const { loadBlocklist, isBlocked } = require('./poller-blocklist');
    ctx.blocklisted = isBlocked(loadBlocklist(showDir), url);
  }
  const { urlCanonicallyChanged, urlChangeRefusal } = require('./url-change-invariant');
  if (candidateUrl && (!existing.url || urlCanonicallyChanged(existing.url, candidateUrl))) {
    // Same preserve set recoverReviewText writes with: the review moved, its
    // aggregator excerpt/stars/score still describe it (rediscover-review-urls
    // rule), so the score-loss refusal must not count them as lost.
    const preserveFields = opts.preserveFields || new Set(require('./rediscovery-candidate').AGGREGATOR_FIELDS);
    const r = urlChangeRefusal(filePath, existing, candidateUrl, { preserveFields });
    ctx.urlChangeRefusal = r ? r.reason : null;
    ctx.outletDomains = outletDomainsFor(outletId);
    const { findCrossShowOwners } = require('./url-ownership');
    ctx.crossShowOwners = findCrossShowOwners(candidateUrl, showId, opts.reviewTextsDir || path.dirname(showDir));
  } else if (existing.fabricatedEntry === true && url) {
    // An invented-url row needs identity proof even at its stored url
    // (acceptRecoveredText step 6), so the proof inputs are needed here too.
    ctx.outletDomains = outletDomainsFor(outletId);
    ctx.crossShowOwners = require('./url-ownership').findCrossShowOwners(url, showId, opts.reviewTextsDir || path.dirname(showDir));
  }
  return ctx;
}

/**
 * May an invented-url flag (fabricatedEntry) clear after the collector stored
 * text from a SERP-found url? (BRO-7171 item b: the collector cleared it when
 * the search returned, before any fetch or proof.) Same identity proof as
 * acceptRecoveredText step 6. `preDiscovery` is the record as it was BEFORE the
 * url flip cleared its old excerpts/print text, since those are the proof inputs.
 * @returns {{clear:boolean, via:string|null, reason:string}}
 */
function fabricatedFlagClearDecision({ filePath, preDiscovery, fetchedText, url, html = null, llmVerified = false, reviewTextsDir = null }) {
  if (!preDiscovery || preDiscovery.fabricatedEntry !== true) return { clear: false, via: null, reason: 'not flagged' };
  if (!url || !fetchedText) return { clear: false, via: null, reason: 'no url or text' };
  const ctx = buildAcceptanceContext(filePath, preDiscovery, url, { llmIdentityVerified: llmVerified === true, reviewTextsDir: reviewTextsDir || undefined });
  ctx.pageByline = pageByline(html, preDiscovery.outletId);
  // Same refusals acceptRecoveredText applies before its identity proof
  // (steps 2 and 6): blocklisted url, a url move the invariant refuses (e.g.
  // the url belongs to another critic's file), a page dated to another
  // production. Second-opinion P1, 2026-11-10.
  if (ctx.blocklisted) return { clear: false, via: null, reason: 'blocklisted url' };
  if (ctx.urlChangeRefusal) return { clear: false, via: null, reason: `url change refused: ${ctx.urlChangeRefusal}` };
  const late = pageDateRefusal(pagePublishDate(html, url), preDiscovery, ctx.show);
  if (late) return { clear: false, via: null, reason: `date implausible: ${late}` };
  const showId = path.basename(path.dirname(filePath)) || preDiscovery.showId;
  const cleanedObj = cleanCandidateText(fetchedText, { url, showId, outletId: preDiscovery.outletId });
  const cleaned = cleanedObj.text || '';
  const p = proveIdentity(preDiscovery, cleaned, url, { ...ctx, pageByline: bylineForCleaned(cleanedObj, ctx.pageByline) });
  return p.proven
    ? { clear: true, via: p.via, reason: 'identity proven' }
    : { clear: false, via: null, reason: `identity unproven: ${(p.missing || []).join('; ')}` };
}

/**
 * Lock, fresh read, gate, ONE write. URL + text + provenance land in the same
 * safeWriteReview call; nothing is written unless the gate accepted.
 *
 * @param {object} args
 * @param {string} args.filePath
 * @param {string} args.rawText
 * @param {string} [args.url]          where the text came from (omit = existing url)
 * @param {string|null} [args.expectUrl] the url on disk when the caller chose
 *                                     what to fetch. When given, a record whose url
 *                                     moved since (another writer) is refused, so
 *                                     old-page text never lands under a new url.
 * @param {{fetchMethod: string, sourceMethod: string, contentTierReasonFallback?: string, urlDiscoveryMethod?: string}} args.labels
 * @param {boolean} [args.dryRun]      decide only
 * @param {Set<string>} [args.tracker] absolute paths this run wrote (scoped staging);
 *                                     tracker.expected (Map) gets each path's landing key
 * @param {object} [args.ctxOpts]      buildAcceptanceContext opts
 * @param {(data: object, decision: object) => void} [args.beforeWrite] add score fields etc.
 * @returns {{ok: boolean, code: string, reason: string, newLen?: number, decision: object, write?: object}}
 */
// Stamps recoverReviewText writes that describe the recovered text or the url move (BRO-9269).
const RECOVERY_META_FIELDS = Object.freeze(['textRecoveryProvenance', 'previousUrl', 'urlDiscoveredAt', 'urlDiscoveryMethod', 'urlCorrectedFrom']);

/**
 * BRO-9312: may this date be written to an undated record? The one check every date writer shares (gap recovery,
 * fillPublishDateFromHtml, both backfills): not in the future (one day of timezone slack) and plausible for this
 * production. @returns {string|null} why not, or null
 */
function dateWriteRefusal(date, data, show, { now = new Date() } = {}) {
  if (date > new Date(now.getTime() + 86400000).toISOString().slice(0, 10)) return `page dated ${date}, in the future`;
  return pageDateRefusal(date, data, show);
}

/** shows.json record for a show id, for callers of the check above that hold none. */
function showById(showId) {
  return getShowById(showId, defaultShowsPath());
}

/**
 * Why a page date the backfill fetched must not be stored, or null. A page that confirms the stored date
 * (within the 7-day rule) is always allowed: it says where the date came from, not a new claim.
 */
function backfillDateRefusal(pageDate, data, show, opts) {
  const refusal = dateWriteRefusal(pageDate, data, show, opts);
  if (!refusal || / in the future$/.test(refusal)) return refusal;
  const held = require('./publish-date-provenance').resolvePageDateReplacement({ storedDate: data.publishDate || null, pageDate });
  if (held.replace && held.divergentDays !== null) return null; // null days: nothing readable stored, so nothing confirmed
  return refusal;
}

/**
 * May the backfill date this stored record from the dateline its text prints? Same vetoes as every other
 * writer: a disagreeing URL date (BRO-5351) and a date implausible for this production.
 * @param {(text: string) => string|null} [opts.readDate]  a second reader, asked only when the text prints no
 *   dateline (never after a refused one) and held to the same vetoes
 * @returns {{date: string, method: string}|{skip: string}|null}  null when the text prints no date
 */
function storedTextDateline(data, { show = null, now = new Date(), readDate = null } = {}) {
  const PD = require('./printed-dateline');
  const fetchedAt = data.textFetchedAt || data.firstSeenAt || null;
  const printed = PD.printedDateline(data.fullText, { show, fetchedAt, now });
  const read = printed || !readDate || !data.fullText ? null : readDate(data.fullText);
  if (!printed && !read) return null;
  const r = printed ? PD.bodyTextPublishDate(data.fullText, { url: data.url, show, fetchedAt, now })
    : require('./publish-date-provenance').bodyPublishDateFallback({ textDate: read, urlDate: data.url ? require('./url-date').extractDateFromUrl(data.url) : null });
  if (!r.publishDate) return { skip: `${printed ? printed.date : read} not stored: ${r.reason}` };
  const refusal = dateWriteRefusal(r.publishDate, data, show, { now });
  return refusal ? { skip: `not stored: ${refusal}` } : { date: r.publishDate, method: printed ? printed.method : 'text-regex' };
}

/**
 * BRO-9312: the date fields a recovered text brings with it. The driver read the page's date for the
 * production check above and then dropped it, so 30% of gap-recovered reviews stayed undated; and a
 * url move clears the old article's date (url-change-invariant), so a found review LOST its date.
 *   - page date (JSON-LD, meta, dateline) first, then the date printed in the text itself;
 *   - fills an undated or provisional record; on a url move it is the new article's date;
 *   - never over a real stored date at the same url;
 *   - a page date that is implausible for this production (pageDateRefusal; the gate itself only checks it on a
 *     url move) or more than 7 days from the provisional date it would replace (BRO-5674) is not stored: it goes
 *     to pageDateCandidate. Stored, it got the record flagged wrongProduction. needsDateRecheck only when a
 *     date is stored: the recheck sweep has nothing to hold an undated record's candidate against.
 * Pure. @returns {object|null} fields to assign: publishDate + dateSource, or the candidate fields
 */
function recoveredDateFields(data, { pageDate = null, rawText = '', url = null, movedUrl = false, show = null, via = '', now = new Date() } = {}) {
  const P = require('./publish-date-provenance');
  if (data.publishDate && !movedUrl && !P.isProvisionalPublishDate(data)) return null;
  let candidate = null;
  if (typeof pageDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(pageDate)) {
    const src = P.htmlDateSourceFor(via);
    const plausible = !dateWriteRefusal(pageDate, data, show, { now });
    if (!plausible || !P.resolvePageDateReplacement({ storedDate: movedUrl ? null : data.publishDate, pageDate }).replace) {
      candidate = { pageDateCandidate: pageDate, pageDateCandidateSource: src, ...(data.publishDate && !movedUrl ? { needsDateRecheck: true } : {}) }; // a move clears the old date
    }
    // null, not delete: a merge-mode safeWriteReview copies a deleted field back from disk.
    const settled = data.pageDateCandidate ? { pageDateCandidate: null, pageDateCandidateSource: null, needsDateRecheck: null } : {};
    if (!candidate) return { publishDate: pageDate, dateSource: src, ...settled };
  }
  // A provisional date is not replaced by a body-text match (collect-review-texts.js, BRO-5090).
  if (data.publishDate && !movedUrl) return candidate;
  const t = require('./printed-dateline').bodyTextPublishDate(rawText, { url, show, now });
  if (!t.publishDate || dateWriteRefusal(t.publishDate, data, show, { now })) return candidate;
  return { publishDate: t.publishDate, dateSource: t.dateSource, ...candidate };
}

/**
 * @param {string} [pageHtml] the page rawText was read from: its printed star is stored with the text (BRO-10032).
 * @param {string} [via] how the page was fetched ('direct', 'archive:<ts>', ...): an archived copy's date
 *   is stored as 'html-archive', which a live page may still replace.
 */
function recoverReviewText({ filePath, rawText, url, headline = null, pageDate = null, pageByline = null, pageHtml = null, via = null, expectUrl, labels, dryRun = false, tracker, ctxOpts = {}, beforeWrite }) {
  const { withReviewTextsLock } = require('./review-texts-lock');
  const run = () => {
    const { readReviewForUpdate, persistReviewViaSafeWrite } = require('./persist-review-snapshot');
    const data = readReviewForUpdate(filePath);
    if (expectUrl !== undefined) {
      const disk = data.url || null;
      const exp = expectUrl || null;
      const moved = (!disk !== !exp) || (!!disk && require('./url-change-invariant').urlCanonicallyChanged(exp, disk));
      if (moved) {
        return { ok: false, code: 'url_moved_during_fetch', reason: `record url changed while fetching (${exp || 'none'} -> ${disk || 'none'})`, decision: null, dryRun };
      }
    }
    // BRO-7986: a pinned url is decided here, before anything is written. The
    // gate below still judges the page actually fetched (url), pinned or not.
    const route = pinnedUrlRoute(data, url);
    if (route.refusal) {
      return { ok: false, code: route.refusal, reason: `${data.url} is pinned (urlVerified/urlManualOverride/_locked); not moving it to ${url}`, decision: null, dryRun };
    }
    const ctx = buildAcceptanceContext(filePath, data, url, ctxOpts);
    const decision = acceptRecoveredText(data, { rawText, url, headline, pageDate, pageByline }, ctx);
    // A trivial variant of a pinned url: same article, stored under the pinned url.
    const moveUrl = decision.urlChanged && !route.keepPinned;
    // BRO-9269: a malformed stored url ('/article/...', 'hhttp://') whose deterministic repair
    // is the fetched url is the same article (url-change-invariant: not a change), but it must
    // still be STORED: kept as-is, the write guard blanks it and the text lands with no url
    // (all-my-sons-west-end-2019 / mary-page-marlowe-west-end-2025 BWW, 2026-12-13).
    const repairUrl = !moveUrl && !route.keepPinned && !!data.url && !/^https?:\/\//i.test(data.url)
      && /^https?:\/\//i.test(url || '') && !/\s/.test(url) && !url.includes('undefined') && !decision.urlChanged;
    if (!decision.accept || dryRun) {
      return { ok: decision.accept, code: decision.code, reason: decision.reason, newLen: decision.cleanedText && decision.cleanedText.length, decision, dryRun };
    }
    const at = new Date().toISOString();
    const text = decision.cleanedText;
    // BRO-9269: what this run stamps, as it was, so a rolled-back write can put it back.
    const dated = recoveredDateFields(data, { pageDate, rawText, url: url || data.url || null, movedUrl: moveUrl, show: ctx.show, via: `${labels.fetchMethod || ''} ${String(via || '').replace(/^url-find:[^:]*:/, '')}` }); // "url-find:WAYBACK_CDX:direct" is a live page
    const { captureStarFromTextOrPage, STAR_CAPTURE_FIELDS } = require('./published-star-capture');
    // A star read at an unchanged url is this review's own, so it stays even when the text does not land.
    const metaFields = [...RECOVERY_META_FIELDS, ...(moveUrl ? STAR_CAPTURE_FIELDS : []), ...Object.keys(dated || {})];
    const priorRecoveryMeta = Object.fromEntries(metaFields.map((k) => [k, Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null]));
    data.textRecoveryProvenance = {
      priorFullTextHash: data.fullText ? sha256(data.fullText) : null,
      priorTextLength: (data.fullText || '').length,
      priorContentTier: data.contentTier || null,
      priorUrl: moveUrl ? (data.url || null) : undefined,
      sourceUrl: route.keepPinned ? url : undefined,
      newFullTextHash: sha256(text),
      method: labels.sourceMethod,
      at,
    };
    if (moveUrl) {
      if (data.url) data.previousUrl = data.url;
      data.url = url;
      data.urlDiscoveredAt = at;
      // Readers key on this (review-guards SERP_DISCOVERY_METHODS, abandonment
      // backfills, rediscovery-candidate repair); a stale value must not survive
      // the move (and a delete would be copied back by merge-mode safeWriteReview).
      data.urlDiscoveryMethod = labels.urlDiscoveryMethod || labels.sourceMethod;
    } else if (repairUrl) {
      data.urlCorrectedFrom = data.url;
      data.url = url;
    }
    // Verdicts judged on the saved error page being replaced go aside with a
    // breadcrumb (judged on the OLD body, so before it is overwritten); the new
    // text is judged fresh (BRO-4383 write guard, rescore).
    require('./error-page-verdict').voidErrorPageVerdicts(data, { at, why: `real text accepted via ${labels.sourceMethod}` });
    const { countWords } = require('./content-quality');
    data.fullText = text;
    data.isFullReview = text.length > 1500;
    data.textWordCount = countWords(text);
    data.textFetchedAt = at;
    data.fetchMethod = labels.fetchMethod;
    if (dated) Object.assign(data, dated);
    data.sourceMethod = labels.sourceMethod;
    data.contentTier = decision.newTier;
    data.contentTierReason = decision.newTierReason || labels.contentTierReasonFallback || null;
    delete data.incompleteReason;
    delete data.incompleteDetail;
    // An invented-url row (fabricatedEntry) whose real review the gate just
    // proved: the flag (clear-only, review-field-edit) goes false with its
    // breadcrumb, or the rebuild keeps skipping the recovered review.
    let fabricatedCleared = null;
    if (data.fabricatedEntry === true) {
      fabricatedCleared = { reason: data.fabricatedReason || null };
      data.fabricatedEntry = false;
      data.fabricatedClearedReason = `real review text accepted at ${data.url} (${labels.sourceMethod}, ${at}); was: ${data.fabricatedReason || 'flagged'}`;
      data.fabricatedReason = null;
    }
    // Accepted on the page's own headline (body never prints the title): persist that
    // evidence so evaluateShowMentionGuard does not re-flag the body as wrong-show.
    if (decision.identityHeadline) data.showIdentityHeadline = decision.identityHeadline;
    captureStarFromTextOrPage(data, pageHtml, {
      show: ctx.show || undefined, filePath,
      sectionOfPage: !!pageHtml && cleanCandidateText(rawText, { url: url || data.url, showId: path.basename(path.dirname(filePath)), outletId: data.outletId }).isolated === true,
    });
    if (beforeWrite) beforeWrite(data, decision);
    if (data.llmScore && data.llmScore.score) {
      require('./rescore-flagging').markRescoreNeeded(data, `fullText recovered via ${labels.sourceMethod}`, undefined, { requeue: true });
    }
    // The url this text must land under: an unlocked url edit merged in by the
    // write (review-field-edit) must not end up holding this text (Codex).
    const storedUrl = (moveUrl || repairUrl) ? url : (data.url || null);
    const write = persistReviewViaSafeWrite(
      { filePath, data, trailingNewline: true },
      // `dated` was read from the NEW page; without the exemption a new page that confirms the old day
      // reads as a carried-over date and is cleared (BRO-9312).
      moveUrl ? { preserveUrlDerivedFields: [...require('./rediscovery-candidate').AGGREGATOR_FIELDS, ...(dated && dated.publishDate ? ['publishDate'] : [])] } : {},
    );
    if (tracker && write.wrote) tracker.add(path.resolve(filePath));
    if (!write.wrote) {
      if (tracker && tracker.expected) tracker.expected.delete(path.resolve(filePath));
      return { ok: false, code: 'write_refused', reason: `write refused by safeWriteReview (${write.skipped || 'unknown'})`, decision, write };
    }
    // safeWriteReview can still flag the record, or keep the old url and roll
    // the text back (regressed-swap / flip-flop paths) while returning
    // wrote:true. Only the record on disk says whether this was a recovery.
    const landed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const verdict = landedAsRecovered(landed, { text, url: storedUrl }, write);
    if (!verdict.ok) {
      if (tracker && tracker.expected) tracker.expected.delete(path.resolve(filePath));
      // BRO-9269: what this run stamped for a recovery that did not land goes back. The
      // invented-url flag first (oklahoma-2019 / avenue-q-2003 stayed unflagged on their
      // invented url after a rollback, with a breadcrumb naming a url they never held); and,
      // when our text is not on disk, the provenance / url-move stamps describing it.
      const fix = readReviewForUpdate(filePath);
      let restore = false;
      if (fabricatedCleared && landed.fabricatedEntry === false && landed.fabricatedClearedReason === data.fabricatedClearedReason) {
        fix.fabricatedEntry = true;
        fix.fabricatedReason = fabricatedCleared.reason;
        fix.fabricatedClearedReason = null; // a delete is merged back from disk
        restore = true;
      }
      if (landed.fullText !== text && landed.textRecoveryProvenance && landed.textRecoveryProvenance.at === at) {
        for (const k of metaFields) fix[k] = priorRecoveryMeta[k];
        restore = true;
      }
      let restoreNote = '';
      if (restore) {
        const w = persistReviewViaSafeWrite({ filePath, data: fix, trailingNewline: true });
        if (!w.wrote) restoreNote = `; restoring the pre-run flag/provenance was refused (${w.skipped || 'unknown'})`;
      }
      return { ok: false, code: 'write_rolled_back', reason: `write landed but ${verdict.why}${restoreNote}`, decision, write };
    }
    // The checkpoint confirms THIS text + url reached origin/main, not whatever
    // another writer left in the file by commit time.
    if (tracker && tracker.expected) tracker.expected.set(path.resolve(filePath), require('./review-texts-checkpoint').landingKey(landed));
    return { ok: true, code: 'accepted', reason: route.keepPinned ? `accepted at pinned url ${landed.url} (fetched ${url})` : decision.reason, newLen: text.length, landedUrl: landed.url, decision, write };
  };
  if (dryRun) return run();
  return withReviewTextsLock(`recover-text:${path.basename(path.dirname(filePath))}/${path.basename(filePath)}`, run);
}

/**
 * LLM identity verdict for a text found at a NEW url (content-verifier). Only
 * asked when the cheap proofs did not settle identity. Never throws.
 */
async function verifyMovedReview({ filePath, show, showId, cleanedText, newUrl, log = console.log }) {
  const { verifyContent, resolveCvMarket } = require('./content-verifier');
  const { isLongRunningProduction } = require('./long-runner-registry');
  const review = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const s = show || {};
  try {
    // venue-write-guard-ok: venue is prompt context for verifyContent, never written to data.
    const v = await verifyContent({
      scrapedText: cleanedText,
      excerpt: review.excerpt || null,
      showTitle: s.title || showId,
      criticName: review.criticName || null,
      outletName: review.outlet || review.outletId || null,
      url: newUrl,
      venue: s.venue || null,
      openingDate: s.openingDate || null,
      publishDate: review.publishDate || null,
      market: resolveCvMarket(s),
      isLongRunningProduction: isLongRunningProduction(s),
      show: s,
    });
    return llmIdentityVerdict(v);
  } catch (e) {
    // An outage is not a "no": the caller must not record the url as refused
    // (ship-check P1: a missing key or API error blacklisted the right link).
    log(`    LLM identity check failed: ${String(e.message).slice(0, 120)}`);
    return null;
  }
}

/**
 * Step 9 of the gate (novel prose over the stored text) evaluated early, so a paid identity
 * call is never spent on a candidate the gain check would refuse anyway. Mirrors the gate: it
 * only applies to a stored review that already holds text and a url (a first url is exempt).
 * @returns {{reason:string}|null}
 */
function noNewProseRefusal(filePath, cleanedText) {
  let existing;
  try { existing = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
  if (!existing || !existing.url || !existing.fullText || !String(existing.fullText).length) return null;
  const v = novelProseVerdict(existing.fullText, cleanedText);
  if (v.ok) return null;
  return { reason: `no material new prose (${v.novel} chars of new prose, need ${v.need}); the page adds only chrome or a teaser of the text already held` };
}

/**
 * recoverReviewText with the paid steps OUTSIDE the lock: a decide-only pass;
 * when the only missing identity proof is the LLM verdict, ask it and decide
 * again; then (live) an optional async prepare step (score extraction) and the
 * locked write, which re-reads the file and re-runs the gate. Shared by
 * recover-serp-text.js and the gap-recovery driver (BRO-7171).
 *
 * @param {object} a  recoverReviewText args plus:
 * @param {object|null} [a.show]  shows.json record (LLM prompt context)
 * @param {(decision:object) => Promise<((data:object)=>void)|null>} [a.prepareWrite]
 * @returns {Promise<{ok:boolean, code:string, reason:string, newLen?:number, decision?:object, llmAsked?:boolean}>}
 */
async function recoverReviewTextVerified({ filePath, rawText, url, headline = null, pageDate = null, pageByline = null, pageHtml = null, via = null, expectUrl, labels, dryRun = false, tracker, ctxOpts = {}, show = null, prepareWrite, log = console.log }) {
  const base = { filePath, rawText, url, headline, pageDate, pageByline, pageHtml, via, expectUrl, labels, ctxOpts };
  let pre = recoverReviewText({ ...base, dryRun: true });
  let llmAsked = false;
  // identity_unproven is the one refusal an LLM verdict can overturn, and only
  // when the verdict is the ONLY missing proof (outlet domain, critic named and
  // no cross-show owner already hold); otherwise the paid call cannot help.
  const missing = (pre.decision && pre.decision.identity && pre.decision.identity.missing) || [];
  const onlyLlmMissing = missing.length === 1 && /no LLM identity verdict/.test(missing[0]);
  if (!pre.ok && pre.code === 'identity_unproven' && onlyLlmMissing) {
    if (dryRun) return { ok: false, code: 'dry_run_needs_llm', reason: 'would ask the LLM identity check, then write if it confirms', decision: pre.decision };
    const showId = path.basename(path.dirname(filePath));
    let outletId;
    try { outletId = JSON.parse(fs.readFileSync(filePath, 'utf8')).outletId; } catch {}
    const cleaned = cleanCandidateText(rawText, { url, showId, outletId });
    // BRO-9515: the identity proof runs before the gain checks, so a page whose "gain" is only
    // chrome around a teaser of the review we already hold (NY Daily News serves ~300 chars + "[…]"
    // + nav) reached the paid LLM, which rightly refused the junk; the ledger then said
    // identity_unproven for a real link. Settle the free no-new-prose refusal first: no LLM call,
    // and the row carries the true reason.
    if (!cleaned.refused) {
      const gainless = noNewProseRefusal(filePath, cleaned.text);
      if (gainless) return { ok: false, code: 'not_materially_longer', reason: gainless.reason, decision: pre.decision, llmAsked: false };
    }
    if (!cleaned.refused) {
      llmAsked = true;
      const verified = await verifyMovedReview({ filePath, show, showId, cleanedText: cleaned.text, newUrl: url, log });
      if (verified === null) {
        return { ok: false, code: 'identity_check_unavailable', reason: 'LLM identity check unavailable (error, not a verdict); try this link again later', decision: pre.decision, llmAsked: true };
      }
      pre = recoverReviewText({ ...base, ctxOpts: { ...ctxOpts, llmIdentityVerified: verified }, dryRun: true });
      if (verified) ctxOpts = { ...ctxOpts, llmIdentityVerified: true };
    }
  }
  if (!pre.ok || dryRun) return { ...pre, llmAsked };
  const beforeWrite = prepareWrite ? await prepareWrite(pre.decision) : null;
  const r = recoverReviewText({ ...base, ctxOpts, tracker, beforeWrite: beforeWrite || undefined });
  return { ...r, llmAsked };
}

module.exports = {
  copyMatchEvidence,
  sectionRecordKind,
  fabricatedFlagClearDecision,
  surnameOf,
  nameWordIn, criticAuthorship, isGenericCritic, excerptOnlyQuoted, newsHeadline, DAYS_IMPLAUSIBLE_BEFORE_OPENING,
  pagePublishDate,
  pageByline,
  pageDateRefusal,
  acceptRecoveredText,
  headlineIdentity,
  pageHeadline,
  HEADLINE_IDENTITY_OUTLETS,
  recoverReviewText,
  recoveredDateFields,
  backfillDateRefusal,
  dateWriteRefusal,
  showById,
  storedTextDateline,
  recoverReviewTextVerified,
  verifyMovedReview,
  noNewProseRefusal,
  buildAcceptanceContext,
  deriveShowTitle,
  cleanCandidateText,
  bylineForCleaned,
  proveIdentity,
  landedAsRecovered,
  pinnedUrl, isTrivialUrlVariant, pinnedUrlRoute,
  llmIdentityVerdict,
  sha256,
  TIER_RANK,
  MIN_TEXT_CHARS,
  novelProseChars,
  MIN_NOVEL_PROSE_CHARS,
  MIN_NOVEL_PROSE_FRAC,
  novelProseVerdict,
};
