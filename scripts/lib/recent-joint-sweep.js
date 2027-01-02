'use strict';
/**
 * recent-joint-sweep.js (BRO-10468): file recent multi-show articles under every show they review.
 *
 * The fan-out runs when an article's text is stored, so a show added to the site after that, or an article stored before
 * the fan-out could read its layout, never got its copy (18 reviews since September 2026). This re-runs the same fan-out
 * over the last months' articles whose address names another running show. flag-combined-reviews.js calls it, which the
 * opening-night poller runs and commits.
 *
 * Older articles had the same gap (144 more reviews, 2001 to 2026), so each run also re-reads one slice of them: every
 * OLDER_SLICES runs or so the whole history is covered, at about half a second an article (70 a slice).
 */
const fs = require('fs');
const path = require('path');
const { isReviewTextFile } = require('./review-text-sidecars');
const { toDateMs } = require('./date-utils');
const { showsNamedByAddress } = require('./joint-article-copies');
const { findRunLineHeadings } = require('./run-line-headings');
const { applyMultiShowFanoutToFile, urlKey } = require('./multi-show-review-fanout');

const SWEEP_DAYS = 120;
const DAY = 86400000;
const OLDER_SLICES = 12;
const QUARTER_HOUR = 900000;

/** Which slice of the show folders this show is in: fixed per id, so no state has to be kept between runs. */
function sliceOf(showId, slices = OLDER_SLICES) {
  let h = 7;
  for (const c of String(showId)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % slices;
}
/** The slice this run reads. By the quarter hour, moved on one each day, so a job that always starts at the same times still meets every slice. */
function sliceForRun(nowMs, slices = OLDER_SLICES) {
  return (Math.floor(nowMs / QUARTER_HOUR) + Math.floor(nowMs / DAY)) % slices;
}

/**
 * @param {{reviewTextsDir:string, shows:object[], nowMs?:number, days?:number, olderSlice?:number|null, dryRun?:boolean, log?:Function}} o
 * @returns {{checked:number, filed:{from:string, to:string, file:string, action:string, strategy:string}[]}}
 */
function sweepRecentJointArticles({ reviewTextsDir, shows, nowMs = Date.now(), days = SWEEP_DAYS, olderSlice = null, dryRun = false, log = () => {} }) {
  const since = nowMs - days * DAY;
  const filed = [];
  let checked = 0;
  const started = (s) => Date.parse(s.previewsStartDate || s.openingDate || '');
  const ended = (s) => (s.closingDate ? Date.parse(s.closingDate) + 60 * DAY : Infinity);
  const inWindow = shows.filter((s) => s && s.id && started(s) <= nowMs + 14 * DAY && ended(s) >= since
    && (s.closingDate || s.status !== 'closed'));
  const seen = new Set();
  const sweep = (folders, candidates, from, to) => {
    for (const show of folders) {
      const dir = path.join(reviewTextsDir, show.id);
      let files;
      try { files = fs.readdirSync(dir).filter((f) => isReviewTextFile(f)); } catch { continue; }
      for (const f of files) {
        let d;
        try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
        if (!d || !d.url || d.multiShowSplitProcessed || typeof d.fullText !== 'string') continue;
        const ms = toDateMs(d.publishDate);
        if (!(ms && ms >= from && ms < to) || seen.has(urlKey(d.url))) continue;
        // An address can name no show at all ("three-off-broadway-plays-to-consider"): billing lines inside say as much.
        if (!showsNamedByAddress(d, candidates, show.id, ms).named.length && findRunLineHeadings(d.fullText).length < 2) continue;
        checked++;
        try {
          const fan = applyMultiShowFanoutToFile(path.join(dir, f), { shows, reviewTextsDir, dryRun });
          // Only an answer ends the article's turn: a hidden or partial copy under one show must not hide the clean one under another.
          if ((fan.children || []).length) seen.add(urlKey(d.url));
          for (const c of fan.children || []) {
            if (c.action !== 'create' && c.action !== 'fill') continue;
            filed.push({ from: show.id, to: c.showId, file: f, action: c.action, strategy: fan.strategy });
            log(`  [joint article${dryRun ? ', would file' : ''}] ${show.id}/${f} → ${c.showId} (${fan.strategy})`);
          }
        } catch (e) { log(`  [joint article] ${show.id}/${f} failed: ${e.message}`); }
      }
    }
  };
  sweep(inWindow, inWindow, since, Infinity);
  if (olderSlice != null) {
    const all = shows.filter((s) => s && s.id);
    sweep(all.filter((s) => sliceOf(s.id) === olderSlice), all, -Infinity, since);
  }
  return { checked, filed };
}

module.exports = { sweepRecentJointArticles, sliceOf, sliceForRun, SWEEP_DAYS, OLDER_SLICES };
