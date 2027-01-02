'use strict';
/**
 * recent-joint-sweep.js (BRO-10468): file recent multi-show articles under every show they review.
 *
 * The fan-out runs when an article's text is stored, so a show added to the site after that, or an article stored before
 * the fan-out could read its layout, never got its copy (18 reviews since September 2026). This re-runs the same fan-out
 * over the last months' articles whose address names another running show. flag-combined-reviews.js calls it, which the
 * opening-night poller runs and commits.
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

/**
 * @param {{reviewTextsDir:string, shows:object[], nowMs?:number, days?:number, dryRun?:boolean, log?:Function}} o
 * @returns {{checked:number, filed:{from:string, to:string, file:string, action:string, strategy:string}[]}}
 */
function sweepRecentJointArticles({ reviewTextsDir, shows, nowMs = Date.now(), days = SWEEP_DAYS, dryRun = false, log = () => {} }) {
  const since = nowMs - days * DAY;
  const filed = [];
  let checked = 0;
  const started = (s) => Date.parse(s.previewsStartDate || s.openingDate || '');
  const ended = (s) => (s.closingDate ? Date.parse(s.closingDate) + 60 * DAY : Infinity);
  const inWindow = shows.filter((s) => s && s.id && started(s) <= nowMs + 14 * DAY && ended(s) >= since
    && (s.closingDate || s.status !== 'closed'));
  const seen = new Set();
  for (const show of inWindow) {
    const dir = path.join(reviewTextsDir, show.id);
    let files;
    try { files = fs.readdirSync(dir).filter((f) => isReviewTextFile(f)); } catch { continue; }
    for (const f of files) {
      let d;
      try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
      if (!d || !d.url || d.multiShowSplitProcessed || typeof d.fullText !== 'string') continue;
      const ms = toDateMs(d.publishDate);
      if (!(ms >= since) || seen.has(urlKey(d.url))) continue;
      // An address can name no show at all ("three-off-broadway-plays-to-consider"): billing lines inside say as much.
      if (!showsNamedByAddress(d, inWindow, show.id, ms).named.length && findRunLineHeadings(d.fullText).length < 2) continue;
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
  return { checked, filed };
}

module.exports = { sweepRecentJointArticles, SWEEP_DAYS };
