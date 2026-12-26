'use strict';

/**
 * fetch-error-breaker.js (BRO-9989): when a page-fetching batch should give up.
 *
 * A run of failures means the scraper is down only when it spans several sites. Ten dead links on one
 * newspaper used to end the critic-name run with 135 of 150 reviews untried, on every run that began
 * with them. A site that fails several times in a row is skipped for the rest of the run instead.
 */
const MAX_CONSECUTIVE_FETCH_ERRORS = 10;
const MIN_FAILING_HOSTS = 4;
const MAX_CONSECUTIVE_HOST_ERRORS = 3;

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'invalid-url'; }
}

function createFetchErrorBreaker() {
  let inARow = 0;
  let failingHosts = new Set();
  const hostErrors = new Map();
  return {
    success(url) {
      inARow = 0;
      failingHosts = new Set();
      hostErrors.delete(hostOf(url));
    },
    error(url) {
      const host = hostOf(url);
      inARow++;
      failingHosts.add(host);
      hostErrors.set(host, (hostErrors.get(host) || 0) + 1);
    },
    /** This site has failed too often this run to be worth another paid fetch. */
    skipHost: (url) => (hostErrors.get(hostOf(url)) || 0) >= MAX_CONSECUTIVE_HOST_ERRORS,
    /** Failures in a row across several sites: the scraper itself is down. */
    scraperDown: () => inARow >= MAX_CONSECUTIVE_FETCH_ERRORS && failingHosts.size >= MIN_FAILING_HOSTS,
    get consecutive() { return inARow; },
  };
}

module.exports = { createFetchErrorBreaker, MAX_CONSECUTIVE_FETCH_ERRORS, MIN_FAILING_HOSTS, MAX_CONSECUTIVE_HOST_ERRORS };
