'use strict';

const { listingPageUrlReason } = require('./non-review-url-patterns');

// BRO-5693: automatic recovery must not undo an approved URL repair by
// refilling the slot with a section index. An explicitly approved listing
// URL still stands, as do genuine review permalinks and non-URL fixes.
function approvedUrlFixListingReason(record, candidateUrl) {
  const fixes = Array.isArray(record?.approvedFixes) ? record.approvedFixes : [];
  const fix = fixes.filter((entry) => entry.field === 'url').at(-1);
  if (!fix || !candidateUrl || candidateUrl === fix.newValue) return null;
  // BRO-10203 / RULE21: a genuine review permalink can still be another
  // production's article. Rating recovery writes through persist-review-snapshot
  // and must reject its whole candidate payload when retrying an approved clear
  // or replacement. A later explicit approval of the URL still wins above.
  // Same-article cleanups (tracking strips, malformed/relative URL repairs)
  // do not reject the article or its payload. Lazy require to avoid a cycle.
  const { urlCanonicallyChanged } = require('./url-change-invariant');
  if (fixes.some(entry => entry.field === 'url' && entry.oldValue === candidateUrl
    && (entry.newValue === '' || urlCanonicallyChanged(entry.oldValue, entry.newValue)))) return 'approved-repair-rejected-url';
  const reason = listingPageUrlReason(candidateUrl);
  return reason && reason !== 'bare-host' ? reason : null;
}

module.exports = { approvedUrlFixListingReason };
