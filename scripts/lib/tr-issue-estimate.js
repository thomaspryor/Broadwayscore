'use strict';
/**
 * BRO-9310: find the Theatre Record issue that printed a 2009-2016 production's
 * press-night reviews when TR's own search cannot.
 *
 * TR search lists about 15 results, newest first, so for a title revived often
 * (Hamlet, Twelfth Night, Hedda Gabler, Much Ado) the 2010-13 West End run is
 * never offered, and for others the only London result is an older production
 * (Beautiful Thing 2013 took the 1994 Donmar issue). A 2010-13 probe found no
 * usable pick for 26 of 146 shows this way.
 *
 * The committed A-Z audit files (data/audit/we-historical-az-<season>.json,
 * built from each issue's "A-Z of productions running in London") date one
 * page roughly every 50 pages of each yearly volume: { issue:
 * "/archive/volume/33/page/425", asAt: "2013-05-21" }. A volume/page link
 * downloads the whole issue holding that page, so the issue dated one to five
 * weeks after press night is found by interpolating between those samples.
 * Checked against 12 known review pages from volumes 32-33: the best guess or
 * its neighbour 50 pages either side holds the review page in all 12.
 */
const fs = require('fs');
const path = require('path');

const TR_VOLUME_YEAR_BASE = 1980;
const DAY = 86400000;
const STEP = 50;
const WINDOW_FROM_DAYS = 3;
const WINDOW_TO_DAYS = 35;
const TARGET_DAYS = 14;

const toMs = (iso) => (iso ? Date.parse(`${String(iso).slice(0, 10)}T00:00:00Z`) : NaN);

/** All dated sample pages, by volume: Map<volume, [{ page, ms }]> sorted by page. */
function issuePageSamples(azDocs) {
  const byVol = new Map();
  for (const doc of azDocs || []) {
    for (const i of (doc && doc.issues) || []) {
      const m = String(i.issue || '').match(/\/archive\/volume\/(\d+)\/page\/(\d+)/);
      const ms = toMs(i.asAt);
      if (!m || Number.isNaN(ms)) continue;
      const vol = Number(m[1]);
      if (!byVol.has(vol)) byVol.set(vol, new Map());
      byVol.get(vol).set(Number(m[2]), ms);
    }
  }
  const out = new Map();
  for (const [vol, pages] of byVol) {
    out.set(vol, [...pages].map(([page, ms]) => ({ page, ms })).sort((a, b) => a.page - b.page));
  }
  return out;
}

/** Estimated issue date of every STEP-th page in a volume, by interpolation. */
function estimatePages(samples, vol) {
  const pts = (samples.get(vol) || []).slice();
  if (!pts.length) return [];
  // Page 1 opens the calendar year (volume = year - 1980).
  const jan1 = Date.UTC(TR_VOLUME_YEAR_BASE + vol, 0, 1);
  if (pts[0].page > 1 && pts[0].ms > jan1) pts.unshift({ page: 1, ms: jan1 });
  const last = pts[pts.length - 1].page;
  const out = [];
  for (let page = 1; page <= last; page = page === 1 ? STEP : page + STEP) {
    let ms;
    const hi = pts.findIndex(p => p.page >= page);
    if (pts[hi].page === page || hi === 0) ms = pts[hi].ms;
    else {
      const a = pts[hi - 1];
      const b = pts[hi];
      ms = a.ms + ((page - a.page) / (b.page - a.page)) * (b.ms - a.ms);
    }
    out.push({ vol, page, ms });
  }
  // Samples can stop before the volume does (volume 32's last dated A-Z page is
  // 1200, 4 December 2012): carry on at the volume's own pages-per-day rate.
  const first = pts[0];
  const end = pts[pts.length - 1];
  const rate = end.ms > first.ms ? (end.page - first.page) / ((end.ms - first.ms) / DAY) : 0;
  if (rate > 0) {
    let page = out.length ? out[out.length - 1].page + STEP : end.page + STEP;
    for (; page <= end.page + 5 * STEP; page += STEP) out.push({ vol, page, ms: end.ms + ((page - end.page) / rate) * DAY });
  }
  return out;
}

/**
 * Up to `max` issue links to try for a show, best first: the page whose
 * estimated issue date is closest to two weeks after press night (within 3 to
 * 35 days), then the pages 50 either side of it. [] when the show has no date
 * or the A-Z samples do not cover its year.
 */
function candidateIssueLinks(show, samples, { max = 3 } = {}) {
  const openMs = toMs(show && (show.openingDate || show.previewsStartDate));
  if (Number.isNaN(openMs)) return [];
  const year = new Date(openMs).getUTCFullYear();
  const vol = year - TR_VOLUME_YEAR_BASE;
  const inWindow = (p) => p.ms >= openMs + WINDOW_FROM_DAYS * DAY && p.ms <= openMs + WINDOW_TO_DAYS * DAY;
  // A December press night is reviewed in the same volume's late pages (the
  // last issue of volume 33 is dated 21 January 2014), so the next volume is
  // only a fallback.
  let fits = estimatePages(samples, vol).filter(inWindow);
  if (!fits.length) fits = estimatePages(samples, vol + 1).filter(inWindow);
  if (!fits.length) return [];
  const target = openMs + TARGET_DAYS * DAY;
  const best = fits.slice().sort((a, b) => Math.abs(a.ms - target) - Math.abs(b.ms - target))[0];
  const order = [best.page, best.page === 1 ? null : Math.max(1, best.page - STEP), best.page === 1 ? STEP : best.page + STEP]
    .filter((p, k, arr) => p != null && arr.indexOf(p) === k);
  return order.slice(0, max).map(p => `https://www.theatrerecord.com/archive/volume/${best.vol}/page/${p}`);
}

/** Read every committed A-Z audit file (missing directory: no samples). */
function loadAzSamples(root = path.join(__dirname, '..', '..')) {
  const dir = path.join(root, 'data', 'audit');
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => /^we-historical-az-\d{4}-\d{4}\.json$/.test(n)).sort(); } catch (_) { return new Map(); }
  const docs = [];
  for (const n of names) {
    try { docs.push(JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'))); } catch (_) { /* unreadable audit file: skip it */ }
  }
  return issuePageSamples(docs);
}

// Press-night window for a review found in an estimated issue: from 7 days
// before opening to 45 days after. Measured on 2010-13 issues, real reviews
// sat 2 days before to 10 days after; strays naming the show were 9 to 54
// days early. A review with no date, or a show with no dates, is kept.
const PRESS_BEFORE_DAYS = 7;
const PRESS_AFTER_DAYS = 45;
function isInPressWindow(pubDate, show) {
  const ref = (show && (show.openingDate || show.previewsStartDate)) || null;
  if (!pubDate || !ref) return true;
  const d = Date.parse(pubDate);
  const o = Date.parse(ref);
  if (!Number.isFinite(d) || !Number.isFinite(o)) return true;
  const days = (d - o) / DAY;
  return days >= -PRESS_BEFORE_DAYS && days <= PRESS_AFTER_DAYS;
}

module.exports = { issuePageSamples, estimatePages, candidateIssueLinks, loadAzSamples, isInPressWindow };
