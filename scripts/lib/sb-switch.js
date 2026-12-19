/**
 * BRO-8330: the one global ScrapingBee (SB) off switch.
 *
 * SCRAPINGBEE_DISABLED=1 (a repo variable, passed into every workflow job next to the key) means SB is
 * intentionally off: no SB request may be made and no SB-dependent check may go red. Only the exact value
 * '1' counts, so the workflow expression and the code can never disagree about what "off" means.
 *
 * BRO-9399 (Dec 15 2026): ScrapingBee is PERMANENTLY off. The owner cancelled the plan. The env-var switch
 * above was fail-open: any environment that held the key without SCRAPINGBEE_DISABLED=1 (the claude.ai
 * cloud environment did) kept spending credits (~70k Dec 10-12) while every check said "off". Off is now
 * hard-coded here and no env var can turn it back on. Re-adding ScrapingBee means editing this file and
 * the guard in scripts/lib/sb-switch.test.mjs on purpose.
 *
 * Callers use scrapingBeeKey(env) instead of reading SCRAPINGBEE_API_KEY themselves; scripts/lib/sb-switch.test.mjs
 * fails if any file that talks to app.scrapingbee.com skips this module.
 */

// Legacy unit tests of the old ScrapingBee code paths can turn it back on inside their own
// test process only: the flag lives on globalThis (survives require-cache resets) and is
// ignored unless node's test runner set NODE_TEST_CONTEXT. No environment variable can set
// it, and sb-switch.test.mjs fails if any non-test file calls the setter.
const TEST_FLAG = Symbol.for('bro9399.scrapingBeeEnabledForTests');
function _enableScrapingBeeForTests(on = true) { globalThis[TEST_FLAG] = !!on; }

// eslint-disable-next-line no-unused-vars
function isScrapingBeeOff(env = process.env) {
  // BRO-9492: in test mode the INHERITED process.env value is ignored: the owner's Mac shell exports
  // SCRAPINGBEE_DISABLED=1 from .env, which failed every legacy SB test in the local land floor. An env
  // object a test passes on purpose still decides.
  if (globalThis[TEST_FLAG] === true && process.env.NODE_TEST_CONTEXT) return env === process.env ? false : String((env && env.SCRAPINGBEE_DISABLED) ?? '') === '1';
  return true; // BRO-9399: permanent, fail-closed. Do not read env here.
}

/** The SB key to use, or '' when SB is off or no key exists. `candidate` lets callers pass an options/.env key. */
function scrapingBeeKey(env = process.env, candidate) {
  if (isScrapingBeeOff(env)) return '';
  return (env && env.SCRAPINGBEE_API_KEY) || candidate || '';
}

/**
 * Remove the key from process.env when off, so a module that reads process.env.SCRAPINGBEE_API_KEY directly
 * (many scripts do, to pass it on as scrapingBeeKey) sees no key. Idempotent. Returns true when off.
 */
function scrubEnvIfOff(env = process.env) {
  if (!isScrapingBeeOff(env)) return false;
  if (env.SCRAPINGBEE_API_KEY) delete env.SCRAPINGBEE_API_KEY;
  return true;
}

// BRO-9399: the free /api/v1/usage meter (0 credits) must keep reading the account even though
// spending is off, so the weekly cost email can still see "something is calling it". Captured
// before the scrub below; only the usage meter may use it (sb-switch.test.mjs enforces).
const _usageMeterKey = (process.env && (process.env.SCRAPINGBEE_USAGE_KEY || process.env.SCRAPINGBEE_API_KEY)) || '';
function usageMeterKey() { return _usageMeterKey; }

/** One-line status for health checks and logs. */
function offStatusLine() {
  return 'ScrapingBee permanently off (plan cancelled, BRO-9399)';
}

scrubEnvIfOff();

module.exports = { isScrapingBeeOff, scrapingBeeKey, scrubEnvIfOff, offStatusLine, usageMeterKey, _enableScrapingBeeForTests };
