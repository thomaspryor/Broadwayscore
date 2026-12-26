/**
 * BRO-8870: launch WSJ's persistent browser context WITHOUT racing the renew
 * lock. The profile claim (which takes the renew lock and throws
 * EPROFILEBUSY when renew-cookies.js holds it) happens BEFORE the launch
 * try-block, so a busy lock aborts the run instead of being read as "real
 * Chrome unavailable" and relaunching the same profile dir unlocked. The
 * bundled-chromium fallback only covers a Chrome launch error, and reuses the
 * dir the claim returned (lock still held).
 * `launch(dir, opts)` is supplied by the headed caller (wsj-otp-login.js), which
 * owns the chromium handle, so this helper never calls chromium itself.
 */
async function launchWsjContext({ launch, claim, launchOpts, log = console.log }) {
  const dir = claim(); // may throw EPROFILEBUSY: deliberately not caught here
  try {
    const context = await launch(dir, { ...launchOpts, channel: 'chrome' });
    log('  -> using installed Google Chrome (channel: chrome)');
    return context;
  } catch (err) {
    log(`  -> real Chrome unavailable (${String(err.message).split('\n')[0]}); falling back to bundled chromium`);
    return launch(dir, launchOpts);
  }
}
module.exports = { launchWsjContext };
