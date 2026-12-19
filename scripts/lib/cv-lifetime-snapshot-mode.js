'use strict';

function shouldWriteSnapshot(argv, showId) {
  return !showId && !argv.includes('--no-snapshot') && !argv.includes('--check-only');
}

module.exports = { shouldWriteSnapshot };
