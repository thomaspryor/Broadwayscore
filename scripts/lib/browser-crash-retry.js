/**
 * Run a browser job again when Chrome itself died, and only then (BRO-10500).
 *
 * The monthly WSJ sign-in refresh of 2027-01-01 ended on one "Page crashed" and would not have
 * tried again until Feb 1. A dead tab says nothing about the login, so a fresh browser is safe;
 * every other error (a wall, a missing button, no code) is the site's answer and is not retried.
 */
'use strict';

const CRASH_RE = /page crashed|target crashed|browser has been closed|browser has disconnected|target closed|target page, context or browser has been closed/i;

const isBrowserCrash = (error) => CRASH_RE.test(String((error && error.message) || error || ''));

/**
 * @param {() => Promise<T>} attempt opens its own browser and closes it
 * @param {{attempts?:number, waitMs?:number, mayRetry?:() => boolean, log?:Function}} [opts]
 *   mayRetry: false stops retries (a one-time code was already asked for)
 * @returns {Promise<T>}
 * @template T
 */
async function withCrashRetry(attempt, { attempts = 3, waitMs = 60000, mayRetry = () => true, log = console.log } = {}) {
  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (error) {
      if (n >= attempts || !isBrowserCrash(error) || !mayRetry()) throw error;
      log(`Chrome died (${String(error.message).split('\n')[0]}), attempt ${n} of ${attempts}; opening a new browser in ${Math.round(waitMs / 1000)}s`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

module.exports = { isBrowserCrash, withCrashRetry };
