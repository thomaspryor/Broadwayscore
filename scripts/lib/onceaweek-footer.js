'use strict';
const crypto = require('crypto');
const { classifyContentTier } = require('./content-quality');
const { isFalseTruncationScore, markRescoreNeeded } = require('./rescore-flagging');
const { preserveTrimBreadcrumb } = require('./trim-breadcrumb');
// BRO-9933: onceaweektheatre review bodies stored before 87b68090a can end with
// a booking line, the venue website, a photo credit and the WordPress tag list.
// This trims stored rows only; new fetches stop before the footer (PATTERNS in
// article-extractor.js). Pure, no I/O. Test: onceaweek-footer.test.mjs.
const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';
const SITE = '(?:https?://)?(?:www\\.)?[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:com|org|net|co\\.uk|org\\.uk|london)(?:/\\S*)?';
const PHOTO = 'Photos?(?: by| credit|:)';
const BOOKING = `(?:Booking )?[Uu]ntil (?:\\d{1,2} )?(?:${MONTHS}) \\d{4}`;
// The website or photo credit must FOLLOW the booking line directly, so a dated
// sentence in the review ("Until 5 June 2021 the theatre was dark.") never matches.
// The tail is names and tags: a word ending a sentence in it means prose, so no cut.
const TAIL = '(?:(?![a-z]{2}[.!?]["\'”’)]?(?:\\s|$))[\\s\\S]){0,500}';
const FOOTERS = [
  `${BOOKING}\\s+(?:${SITE}|${PHOTO})${TAIL}`,
  `www\\.\\S+\\s+${PHOTO}${TAIL}`,
  `${PHOTO} [^.!?\\n]{0,80}`,
].map(body => new RegExp(`([.!?]["'”’)]?)\\s+${body}$`));

const TRIM_REASON = 'booking line, photo credit and tags removed (BRO-9933)';

/** Text without the footer, or null when there is no footer to cut. */
function stripOnceAWeekFooter(text) {
  if (typeof text !== 'string') return null;
  for (const re of FOOTERS) {
    const m = re.exec(text);
    if (m) return text.slice(0, m.index + m[1].length);
  }
  return null;
}

/** The record with its footer cut (tier not re-graded), or null. Locked rows are left alone. */
function stripRecord(d, at, { strip = stripOnceAWeekFooter, reason = TRIM_REASON } = {}) {
  if (!d || d._locked === true) return null;
  const text = strip(d.fullText);
  if (text === null) return null;
  const out = { ...d, fullText: text };
  const words = text.split(/\s+/).filter(Boolean).length;
  for (const f of ['textWordCount', 'wordCount']) if (typeof out[f] === 'number') out[f] = words;
  const norm = (s) => String(s).replace(/\s+/g, ' ').trim().toLowerCase();
  if (out.llmPullQuote && !norm(text).includes(norm(out.llmPullQuote))) out.llmPullQuote = null;
  // Push restore must not read the old (longer) copy as richer text.
  out.fullTextTrimmed = preserveTrimBreadcrumb(d.fullTextTrimmed, {
    reason,
    fromLength: d.fullText.length,
    toLength: text.length,
    priorFullTextHash: crypto.createHash('sha256').update(d.fullText).digest('hex'),
    at,
  });
  return out;
}

/**
 * stripRecord plus the tier re-graded on the cut text. A row whose score was made under the
 * "text may be cut off" warning the footer caused is queued for a rescore (BRO-4804 rule);
 * every other score stands, since a footer holds no verdict.
 */
function trimAndRegrade(d, at, options) {
  const out = stripRecord(d, at, options);
  if (!out) return null;
  const tier = classifyContentTier(out);
  // Cutting a footer removes no review text, so it can never turn a complete review into a truncated one
  // (BRO-10312: a text then ending on an unpunctuated photo caption graded as cut off).
  if (!(d.contentTier === 'complete' && tier.contentTier === 'truncated')) {
    out.contentTier = tier.contentTier;
    out.contentTierReason = tier.tierReason;
  }
  if (isFalseTruncationScore(out, null)) {
    markRescoreNeeded(out, 'false-truncation-warning', at, { requeue: true });
    delete out.rescoreCompletedAt;
  }
  return out;
}

module.exports = { stripOnceAWeekFooter, stripRecord, trimAndRegrade, TRIM_REASON };
