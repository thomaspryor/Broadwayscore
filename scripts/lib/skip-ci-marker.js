'use strict';
/**
 * What GitHub treats as a CI-skip marker in a pushed head commit's message
 * (it then starts no push-triggered workflow). One source of truth, kept
 * dependency-free so hook code (land-preflight.mjs, BRO-7353) can use it
 * without loading landing-ci-coverage.js's gh/fetch code (BRO-4643).
 */
const SKIP_MARKER = /\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]|skip-checks:\s*true/i;

function hasSkipCiMarker(message) {
  return SKIP_MARKER.test(String(message || ''));
}

// Replacing with a space also prevents fragments on either side joining into a new marker.
function neutralizeSkipCiMarkers(message) {
  let result = String(message || '');
  while (hasSkipCiMarker(result)) result = result.replace(SKIP_MARKER, ' ');
  return result;
}

/**
 * A commit made by someone else (Codex committing by itself) can still be the
 * tip with a marker in it. Put a clean empty commit on top rather than rewrite
 * it, which may already be pushed. `git` is (argv) => stdout. -> true if added.
 */
function ensureTipStartsCi(git, identity = []) {
  if (!hasSkipCiMarker(git(['log', '-1', '--format=%B']))) return false;
  git([...identity, 'commit', '--allow-empty', '-q', '-m', 'chore(land): trigger land.yml']);
  return true;
}

module.exports = { SKIP_MARKER, hasSkipCiMarker, neutralizeSkipCiMarkers, ensureTipStartsCi };
