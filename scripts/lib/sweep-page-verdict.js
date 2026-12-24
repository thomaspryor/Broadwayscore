'use strict';

/**
 * sweep-page-verdict.js (BRO-4795)
 *
 * Is a fetched or cached aggregator page the page of `show`? The single gate
 * scripts/sweep-we-aggregators.js runs before it extracts from, or archives, a page.
 *
 * verifyAggregatorUrl() alone compares slug, title and market. It accepted The
 * Stage's 2021 Lloyd Webber "Cinderella" round-up for the 2026 Palladium panto,
 * the page corpus-drift:aggregator-archive-integrity kept flagging. Sources whose
 * HTML that audit scans must therefore also pass checkArchiveCategory(), the
 * audit's own predicate, so the sweep can never write a page the audit rejects.
 */

const fs = require('fs');
const { verifyAggregatorUrl } = require('./show-match-verifier');
const { checkArchiveCategory } = require('./archive-cache-guard');
const { SOURCES } = require('./aggregator-archive-scan');

// The sweep's own aggregator names -> aggregator-archive directory. A name not
// here (westendtheatre) is already the directory name.
const ARCHIVE_SOURCE = { thestage: 'thestage-roundups' };

/**
 * @param {{aggregator:string, url:string, html:string, show:object, siblingCategories?:string[]}} args
 * @returns {{ok:boolean, by:('verifier'|'archive-guard'|null), reason:(string|null), signals?:object}}
 */
function sweepPageVerdict({ aggregator, url, html, show, siblingCategories }) {
  const v = verifyAggregatorUrl({
    url,
    html,
    show: {
      id: show.id,
      title: show.title,
      venue: show.venue,
      openingDate: show.openingDate,
      category: show.category,
    },
  });
  if (!v.isValid) return { ok: false, by: 'verifier', reason: v.rejectReason, signals: v.signals };
  if (SOURCES.includes(ARCHIVE_SOURCE[aggregator] || aggregator)) {
    const c = checkArchiveCategory(html, show, siblingCategories);
    if (!c.ok) return { ok: false, by: 'archive-guard', reason: c.reason };
  }
  return { ok: true, by: null, reason: null };
}

/** Move a poisoned archive aside as `<file>.mismatch`, as the other archive readers do. */
function quarantineArchive(archivePath) {
  try {
    fs.renameSync(archivePath, `${archivePath}.mismatch`);
    return true;
  } catch (e) {
    console.error(`  [archive] could not quarantine ${archivePath}: ${e.message}`);
    return false;
  }
}

module.exports = { sweepPageVerdict, quarantineArchive };
