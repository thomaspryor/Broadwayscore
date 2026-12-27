'use strict';
/**
 * BRO-10035: undo a plan's review-text edits when its validation fails. The executor rolled shows.json back but left
 * review files the plan had already moved, and push-review-texts runs `if: always()`, so reviews could be pushed onto a
 * page that was never added. Only in CI, where data/review-texts is a fresh clone holding nothing but this plan's
 * writes; a local clone may hold someone's edits.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function rollbackReviewTexts(dir, { ci = process.env.GITHUB_ACTIONS === 'true' } = {}) {
  if (!ci || !fs.existsSync(path.join(dir, '.git'))) return false;
  try {
    execFileSync('git', ['-C', dir, 'reset', '--hard', '-q', 'HEAD'], { stdio: 'pipe' });
    execFileSync('git', ['-C', dir, 'clean', '-fdq'], { stdio: 'pipe' });
    return true;
  } catch (e) {
    console.error(`  review-texts rollback failed: ${e.message}`);
    return false;
  }
}

module.exports = { rollbackReviewTexts };
