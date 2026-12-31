// BRO-10227: a show's earlier or later run has its own folder, so the sibling
// URL guard never sees it. A gather merge swapped Hand to God's 2014 Daily News
// review onto the 2015 Broadway review's address (undated, so the wrong-year
// guard could not object either), and the next text refresh fetched the 2015
// text.
'use strict';

const fs = require('fs');
const path = require('path');
const { extractDateFromUrl } = require('./url-date');
const { isReviewTextFile } = require('./review-text-sidecars');
const { isWrongRunFlagged } = require('./merge-review-fields');

const OPENING_WINDOW_DAYS = 60;
const RUN_SUFFIX_RE = /(?:-(?:off-broadway|off-west-end|west-end|regional|tour))?-\d{4}$/;

/** True when `url` carries a date within the opening window of `show`. */
function datedNearOpening(url, show) {
  const found = extractDateFromUrl(url);
  const opening = Date.parse((show && show.openingDate) || '');
  if (!found || !found.date || !Number.isFinite(opening)) return false;
  return Math.abs(new Date(found.date).getTime() - opening) <= OPENING_WINDOW_DAYS * 86400000;
}

/**
 * The other-run file that already records `url`, or null. "Other run" = a
 * sibling folder whose id differs only in market and year.
 * @returns {{ runId: string, filename: string } | null}
 */
function otherRunHoldingUrl({ showDir, url, normalizeUrl }) {
  const own = path.basename(showDir);
  const base = own.replace(RUN_SUFFIX_RE, '');
  if (base === own) return null;
  const root = path.dirname(showDir);
  const want = normalizeUrl(url);
  if (!want) return null;
  let dirs;
  try { dirs = fs.readdirSync(root).filter((d) => d !== own && d.replace(RUN_SUFFIX_RE, '') === base); } catch { return null; }
  for (const runId of dirs) {
    let files;
    try { files = fs.readdirSync(path.join(root, runId)).filter((f) => isReviewTextFile(f)); } catch { continue; }
    for (const filename of files) {
      let d;
      try { d = JSON.parse(fs.readFileSync(path.join(root, runId, filename), 'utf8')); } catch { continue; }
      // A copy that run has rejected is no claim on its current address. The
      // flag says nothing about the address it moved away from.
      const current = isWrongRunFlagged(d) ? [] : [d.url, d.playbillVerdictUrl];
      const held = [...current, d._urlChangedClear && d._urlChangedClear.from];
      if (held.some((u) => u && normalizeUrl(u) === want)) return { runId, filename };
    }
  }
  return null;
}

/**
 * The merge refusal: the stored address is dated to this show's opening, the
 * incoming one is undated and another run of the show already records it.
 */
function swapTakesOtherRunUrl({ showDir, show, existingUrl, incomingUrl, normalizeUrl }) {
  if (!showDir || !datedNearOpening(existingUrl, show) || extractDateFromUrl(incomingUrl)) return null;
  return otherRunHoldingUrl({ showDir, url: incomingUrl, normalizeUrl });
}

module.exports = { swapTakesOtherRunUrl, otherRunHoldingUrl, datedNearOpening };
