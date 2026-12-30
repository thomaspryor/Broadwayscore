'use strict';
/**
 * hidden-no-text-refetch.js (BRO-10339): which hidden reviews the collector fetches so the hidden-sibling vote
 * (settle-hidden-sibling-reviews.js) has an article to judge, and what a fetch may write.
 *
 * A review hidden as "another production" by an automatic rule, dated inside its own page's run, with no stored
 * article, was never looked at again: the collector skips every wrongProduction file. The fetched body goes to
 * wrongFullText (where quarantined bodies live) and nothing else changes: the flag stays on, the vote decides.
 *
 * Pure (CLAUDE.md §15).
 */
const { isHiddenAsOtherRun, ownPageHold, runsOnDate, storedBody, MIN_BODY } = require('./hidden-sibling-refile');
const { quarantineBody } = require('./quarantine-body');
const { isFallbackPublishDate } = require('./fallback-date-source');

const COOLDOWN_DAYS = 30;
const CAPPED_COOLDOWN_DAYS = 1; // a spend cap says nothing about the url, but must not be retried every run
const PER_RUN_CAP = 10;
const STAMP = 'hiddenTextFetch';
const DAY_MS = 24 * 60 * 60 * 1000;
// A live stub this long must share a passage with the parked body before a release can restore it
// (quarantine-body.js releasedBodyRestoreVerdict), so fetching beside one risks a text nothing can use.
const MAX_LIVE_STUB = 200;

/**
 * @param {object} d     the review record
 * @param {object} show  the shows.json entry of the page it sits on
 */
function needsHiddenTextFetch(d, show, now = Date.now()) {
  if (!d || !show || d.wrongProduction !== true) return false;
  if (!/^https?:\/\//.test(String(d.url || ''))) return false;
  if (!isHiddenAsOtherRun(d) || ownPageHold(d)) return false;
  if (storedBody(d).trim().length >= MIN_BODY || String(d.fullText || '').trim().length >= MAX_LIVE_STUB) return false;
  // The settler never votes on a guessed date, so a fetch for one would be paid for and never read.
  if (!runsOnDate(d, null, [show], now).length || isFallbackPublishDate(d)) return false;
  const last = d[STAMP] && Date.parse(d[STAMP].at);
  // 'stored' with no text means a merge dropped the body and kept the stamp: fetch it again.
  if (!last || d[STAMP].outcome === 'stored') return true;
  return now - last >= (d[STAMP].outcome === 'capped' ? CAPPED_COOLDOWN_DAYS : COOLDOWN_DAYS) * DAY_MS;
}

/**
 * Record a fetch on a fresh read of the record. Mutates `d`. `text` is null when the fetch gave nothing usable
 * (`why` says what), which starts the cooldown. No flag, url, score or tier is touched.
 * @returns {boolean} true when the body was stored
 */
function applyHiddenTextFetch(d, { text = null, why = null, method = null } = {}, now = Date.now()) {
  const body = String(text || '').trim();
  // Re-checked on the fresh read: another writer may have cleared the flag or filled the text meanwhile.
  const stillWanted = d.wrongProduction === true && storedBody(d).trim().length < MIN_BODY;
  const store = stillWanted && body.length >= MIN_BODY;
  if (store) {
    // A short live stub (excerpt) stays where it is; only the parked copy is written.
    const parked = { fullText: body };
    quarantineBody(parked);
    d.wrongFullText = parked.wrongFullText;
    d.quarantinedWordCount = parked.quarantinedWordCount;
  }
  d[STAMP] = { at: new Date(now).toISOString(), method, outcome: store ? 'stored' : (why || (stillWanted ? 'too-short' : 'not-needed')) };
  return store;
}

/**
 * Which collector runs queue these: ordinary and named-file runs only. A show-filtered run is an opening-night poll,
 * and targeted drains ask for something else.
 */
function hiddenFetchRunAllowed({ disabled, showFiltered, reasonFilters = 0, contentTierFilter, priority, outletTier } = {}) {
  return !disabled && !showFiltered && !reasonFilters && !contentTierFilter && priority !== 'tier1' && !outletTier;
}

module.exports = { hiddenFetchRunAllowed, needsHiddenTextFetch, applyHiddenTextFetch, COOLDOWN_DAYS, PER_RUN_CAP, STAMP };
