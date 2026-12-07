'use strict';
/**
 * BRO-8852: the outlet display-name rule, as a leaf.
 *
 * It lived in review-completeness.js, whose lazy loadRebuild() require()s rebuild-all-reviews.js by a computed path.
 * NFT resolves that path, so any module that took outletDisplayName from review-completeness (opening-night-lane/
 * trust-model.js, reached from the detect route through review-write-guard.js) dragged the whole rebuild into
 * api/admin/ingest-review/detect, and the rebuild's per-show path joins made NFT glob data/ (1GB traced vs a 200MB
 * budget). Keep this file free of requires of anything but review-normalization.
 * Guard: tests/unit/trace-excludes-data-dirs.test.mjs ("never reaches ... the rebuild").
 */

// An outlet id, not a display name: lowercase letters/digits joined by hyphens ("chicagotribune", "one-minute-critic").
const OUTLET_ID_SHAPE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;

function outletDisplayName(outletId) {
  if (!outletId) return null;
  const { getOutletDisplayName } = require('./review-normalization');
  const name = getOutletDisplayName(outletId);
  return name && !OUTLET_ID_SHAPE.test(name) ? name : null;
}

module.exports = { outletDisplayName, OUTLET_ID_SHAPE };
