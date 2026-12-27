'use strict';

const fs = require('fs');
const path = require('path');

// The per-push gate has no report consumer and must not dirty the shared report.
function writeNonReviewReport(file, report, { gate = false } = {}) {
  if (gate) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
  return true;
}

module.exports = { writeNonReviewReport };
