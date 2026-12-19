'use strict';
/**
 * BRO-8672: the lane watchdog hands the census's missing review URLs to the running lane's manual inbox.
 *
 * Inter Alia, 2026-12-01: the watchdog census (scripts/lib/press-night-census.js) read the BWW roundup at 04:49Z and
 * listed 9 outlets the live site lacked, each with its review URL. The stuck check (auto-fallback.js stuckVerdict)
 * rightly said wait, and nothing else used those URLs, so the lane published 2 reviews by 04:55Z while about 13 were out.
 * A person queued the URLs into the inbox at 04:50Z and they were live by about 05:15Z. This does that step each tick.
 *
 * Inbox rows are the lane's MANUAL_SOURCE: fetched, date-checked (+/-1 day of the night), scored and guarded like any
 * URL a person adds; a syndicated copy is held against its original, and a wrong-night page is rejected. So the feed
 * adds nothing the lane would not check itself.
 *
 * Each URL is added once per night: a URL already in the inbox in ANY status (waiting, published, rejected, drained) is
 * skipped. manual-inbox addEntries re-queues a rejected or drained entry, which is right for a person's retry but would
 * make the watchdog re-add (and re-alert) a rejected URL every 5 minutes.
 *
 * Kept outside scripts/lib/opening-night-lane/ on purpose: everything that folder requires joins the lane code hash
 * (rehearsal.js laneCodeFiles), and this runs only in the watchdog job.
 */

const ADDED_BY = 'lane-watchdog-census';
// A roundup lists 10-30 reviews; a tick never adds more than this (a parser gone wrong cannot flood the lane).
const MAX_PER_TICK = 30;

/** The BWW roundup page itself (or any aggregator roundup) is never a review URL for the inbox. */
function isRoundupPage(url) {
  return /broadwayworld\.com\/(?:[a-z-]+\/)?article\/Review-Roundup/i.test(url);
}

/**
 * Pure. The inbox lines for census reviews the live site lacks.
 * @param {Array<{outletId?:string, url?:string, critic?:string}>} missing censusVerdict(...).missing entries
 * @param {Array<{url:string}>} inboxEntries the show's inbox entries, all statuses (manual-inbox entriesFor)
 * @returns {Array<{url, outletId?, critic?}>}
 */
function censusInboxLines({ missing = [], inboxEntries = [], max = MAX_PER_TICK } = {}) {
  const { normalizeUrl } = require('./opening-night-lane/manual-inbox');
  const seen = new Set((inboxEntries || []).map((e) => e && normalizeUrl(e.url)).filter(Boolean));
  const lines = [];
  for (const e of missing || []) {
    if (lines.length >= max) break;
    const url = String((e && e.url) || '').trim();
    const norm = normalizeUrl(url);
    if (!norm || isRoundupPage(url) || seen.has(norm)) continue;
    seen.add(norm);
    lines.push({ url, ...(e.outletId ? { outletId: String(e.outletId) } : {}),
      ...(e.critic && !/^unknown$/i.test(String(e.critic)) ? { critic: String(e.critic) } : {}) });
  }
  return lines;
}

/**
 * One watchdog tick's feed. Only while a lane holds the show's lease (the lane is the only reader of the inbox; with no
 * lane the regular pipeline owns the show). Every failure is logged and swallowed: the feed never stops the watchdog.
 * @param {object} args
 *   show: {id}; laneHoldsLease: boolean; missing: censusVerdict missing entries (with urls); dryRun?; env?
 *   ports: {readInbox(showId) -> entries[], addInbox({show, lines, addedBy}) -> {ok, added, duplicates, reason?}}
 * @returns {{added:number, skipped?:string, lines?:Array}}
 */
function feedCensusToInbox({ show, laneHoldsLease, missing, dryRun = false, env = process.env, ports, log = console.log }) {
  if (env.OPENING_NIGHT_LANE_CENSUS_FEED_DISABLED === 'true') return { added: 0, skipped: 'disabled (OPENING_NIGHT_LANE_CENSUS_FEED_DISABLED)' };
  if (env.OPENING_NIGHT_LANE_INBOX_DISABLED === 'true') return { added: 0, skipped: 'the lane inbox is disabled' };
  if (!show || !laneHoldsLease) return { added: 0, skipped: 'no lane holds the lease' };
  const withUrl = (missing || []).filter((e) => e && e.url);
  if (!withUrl.length) return { added: 0, skipped: 'no missing census review carries a URL' };
  let entries;
  try { entries = ports.readInbox(show.id) || []; } catch (e) {
    log(`::warning::census feed: inbox read failed (${String(e && e.message).slice(0, 120)}); nothing added this tick`);
    return { added: 0, skipped: 'inbox unreadable' };
  }
  const lines = censusInboxLines({ missing: withUrl, inboxEntries: entries });
  if (!lines.length) return { added: 0, skipped: 'every missing census URL is already in the inbox' };
  if (dryRun) {
    log(`dry-run: would add ${lines.length} census URL(s) to the lane inbox: ${lines.map((l) => l.url).join(' ')}`);
    return { added: 0, skipped: 'dry-run', lines };
  }
  try {
    const res = ports.addInbox({ show: show.id, lines, addedBy: ADDED_BY });
    if (!res || !res.ok) {
      log(`::warning::census feed: inbox add refused (${(res && (res.reason || res.detail)) || 'unknown'})`);
      return { added: 0, skipped: 'inbox add refused', lines };
    }
    const added = (res.added || []).length;
    log(`::notice::census feed: added ${added} census URL(s) to the lane inbox for ${show.id}: ${lines.map((l) => `${l.outletId || '?'} ${l.url}`).join('; ')}`);
    return { added, lines };
  } catch (e) {
    log(`::warning::census feed: inbox add failed (${String(e && e.message).slice(0, 120)})`);
    return { added: 0, skipped: 'inbox add failed', lines };
  }
}

/** The real ports: the inbox branch through manual-inbox's compare-and-swap writes. */
function realInboxPorts({ repoDir }) {
  const inbox = require('./opening-night-lane/manual-inbox');
  return {
    readInbox: (showId) => inbox.entriesFor(inbox.readSync({ repoDir }), showId),
    addInbox: (args) => inbox.addSync({ repoDir }, args),
  };
}

module.exports = { ADDED_BY, MAX_PER_TICK, censusInboxLines, feedCensusToInbox, realInboxPorts, isRoundupPage };
