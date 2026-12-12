/**
 * archive-mirror-guard.js (BRO-8883)
 *
 * Root cause of the "no unreviewed cross-outlet attribution suspects remain"
 * class (BRO-7449, BRO-7973, BRO-8639, BRO-8891): Show Score links the
 * Lion King 1997 notices to jasonraize.net (The Raize Resource, a fan archive
 * that reprints OTHER papers' reviews) and labels the outlet "jasonraize".
 * gather-reviews filed each reprint as jasonraize--<real critic>.json. Every
 * triage re-credited or removed the file, and the next Show Score gather wrote
 * it again, so the audit went red once more.
 *
 * The mirror outlet carries no original reviews: every page on it is a reprint
 * of another paper's review (filed there already, or to be recovered under it).
 * Such a page is never filed as a record of the mirror outlet.
 *
 * Pure function: tests require() it (CLAUDE.md section 15).
 */
'use strict';

const ARCHIVE_MIRROR_HOSTS = new Set(['jasonraize.com', 'jasonraize.net']);

function hostOf(url) {
  try {
    return new URL(String(url)).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

function isArchiveMirrorUrl(url) {
  let host = hostOf(url);
  if (!host) return false;
  // A Wayback snapshot of the mirror: web.archive.org/web/<ts>/http://www.jasonraize.net/...
  if (host === 'web.archive.org' || host === 'archive.org') {
    const m = String(url).match(/\/web\/\d+[a-z_]*\/(https?:\/\/[^/]+)/i);
    if (m) host = hostOf(m[1]);
  }
  return [...ARCHIVE_MIRROR_HOSTS].some((h) => host === h || host.endsWith('.' + h));
}

/**
 * @param {{outletId?: string, criticName?: string, url?: string}} review
 * @param {Object<string, {domain?: string, defaultCritic?: string}>} outletRegistry registry `outlets` map
 * @returns {{refuse: boolean, reason?: string}}
 */
function archiveMirrorForeignCritic(review, outletRegistry) {
  if (!review || !review.url || !review.outletId) return { refuse: false };
  const entry = (outletRegistry || {})[review.outletId];
  if (!entry || !entry.domain) return { refuse: false };
  // The outlet must BE the mirror (its registry domain is an archive host),
  // and the review's URL must sit on that host.
  if (!isArchiveMirrorUrl(`https://${entry.domain}/`)) return { refuse: false };
  if (!isArchiveMirrorUrl(review.url)) return { refuse: false };
  // Every record on the mirror outlet is a reprint (BRO-4204 marks the registry's own
  // defaultCritic record isNotReview), so no byline, placeholder or not, is the mirror's own.
  return {
    refuse: true,
    reason: `archive mirror ${entry.domain} only reprints other outlets' reviews; not filed under the mirror outlet`,
  };
}

module.exports = { ARCHIVE_MIRROR_HOSTS, isArchiveMirrorUrl, archiveMirrorForeignCritic };
