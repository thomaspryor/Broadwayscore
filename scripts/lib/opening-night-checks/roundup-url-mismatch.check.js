'use strict';

const fs = require('fs');
const path = require('path');

const { urlMentionsAnySlug, buildAcceptSlugs, urlSearchSlug } = require('./slug-mismatch.check.js');

const { shippedByAnotherFile } = require('../sweep-shipped-source.js');

const name = 'roundup-url-mismatch';
const description = 'Source review-text file has bwwRoundupUrl whose slug does not match this show (cross-show attribution)';

/**
 * BRO-10359: a review moved here from the show it was wrongly filed under keeps the roundup link of the page that listed
 * it. The link names the OLD show because the old filing was the mistake, now corrected. (grease-2007 -> grace-2012,
 * Metro's review of Grace, 2026-12-31: the correction itself was listed as a new problem 40 minutes later.)
 */
function movedWithItsRoundup(data, show, urlSlug) {
  const from = String((data._renamedFrom && data._renamedFrom.file) || '').split('/')[0];
  if (!from || from === show.id) return false;
  const old = from.replace(/-(?:off-)?(?:west-end|broadway)(?=-\d{4}$)|-(?:tour|regional)(?=-\d{4}$)/, '').replace(/-\d{4}$/, '');
  return old.length >= 4 && urlMentionsAnySlug(urlSlug, [old]);
}

/** A mismatch on a review the site shows. An excluded copy is backlog. */
const isShippedMismatch = (v) => !!v && v.shipped === true;

function run(show, context) {
  const showDir = path.join(context.reviewTextsRoot, show.id);
  if (!fs.existsSync(showDir)) {
    return { ok: true, severity: 'ok', message: 'No review-texts dir — skipping' };
  }

  const acceptSlugs = buildAcceptSlugs(show);
  if (acceptSlugs.length === 0) {
    return { ok: true, severity: 'ok', message: 'Could not derive show slugs — skipping' };
  }

  // Map of URL → review in reviews.json (to check if mismatched file actually shipped)
  const shippedByUrl = new Set(
    (context.reviewsDoc[show.id] || []).map(r => r.url).filter(Boolean)
  );

  let files;
  try {
    files = fs.readdirSync(showDir).filter(f => f.endsWith('.json'));
  } catch (err) {
    return { ok: true, severity: 'ok', message: `Could not read review-texts dir: ${err.message}` };
  }

  const mismatches = [];
  const saved = [];
  for (const filename of files) {
    const filePath = path.join(showDir, filename);
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (data) saved.push({ filename, filePath, data });
    } catch { /* unreadable file: skipped */ }
  }
  for (const file of saved) {
    const { filename, data } = file;
    const roundupUrl = data.bwwRoundupUrl;
    if (!roundupUrl) continue;

    const urlSlug = urlSearchSlug(roundupUrl);
    if (urlMentionsAnySlug(urlSlug, acceptSlugs)) continue;
    if (movedWithItsRoundup(data, show, urlSlug)) continue;

    // BRO-8697: an excluded copy that shares the live review's URL did not ship.
    const shipped = data.url && shippedByUrl.has(data.url)
      && !shippedByAnotherFile(file, saved, show, context.reviewsDoc[show.id] || []);
    mismatches.push({
      filename,
      bwwRoundupUrl: roundupUrl,
      url: data.url || null,
      shipped: Boolean(shipped),
    });
  }

  if (mismatches.length === 0) {
    return {
      ok: true,
      severity: 'ok',
      message: `All bwwRoundupUrl values match show slug`,
    };
  }

  // Any mismatch is an error when the review actually shipped (in reviews.json).
  // Warning-only for excluded files — they shouldn't exist but aren't contaminating output.
  const shippedMismatches = mismatches.filter(m => m.shipped);
  const severity = shippedMismatches.length > 0 ? 'error' : 'warning';

  const message = mismatches.map(m =>
    `[${m.shipped ? 'SHIPPED' : 'excluded'}] ${m.filename}: bwwRoundupUrl points to different show — ${m.bwwRoundupUrl}`
  ).join('\n');

  return {
    ok: false,
    severity,
    message,
    details: {
      mismatches,
      acceptSlugs,
      showId: show.id,
      // Self-declared remediation (task #389 pattern, extended for BRO-219).
      // alert, not workflow: cross-show attribution needs a human to confirm
      // before either excluding the review or correcting the roundup URL.
      remediation: {
        kind: 'alert',
        key: `roundup-url-mismatch:${show.id}`,
        conditionKey: `opening-night-roundup-url-mismatch-${show.id}`,
        title: `Roundup URL cross-show mismatch on ${show.title || show.id}`,
        description: message,
        severity,
        reason: `${mismatches.length} bwwRoundupUrl value(s) point to a different show`,
      },
    },
  };
}

module.exports = { name, description, run, isShippedMismatch };
