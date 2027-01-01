#!/usr/bin/env node

/**
 * WSJ scripted login via email one-time-passcode.
 *
 * Root cause chain (task #779): macOS Tahoe no longer persists httpOnly
 * cookies to Safari's Cookies.binarycookies, so extract-safari-cookies.py
 * can never recover djcs_session/djcs_auto for WSJ. Fully scripted
 * password-based login (local Playwright AND Browserbase with
 * solveCaptchas) is separately blocked: Dow Jones SSO's anti-bot layer
 * either stalls at a DataDome challenge page or accepts the CAPTCHA and
 * then fake-rejects the correct password with "login details incorrect"
 * (reproduced live 2026-08-02, matches the documented note in
 * collect-review-texts.js knownBlockedSites). The email-OTP flow has no
 * password-based check to fake-reject — request a code, read it from
 * Gmail, submit it. Verified working end-to-end 2026-08-02.
 *
 * Writes data/cookies/wsj.json in the same schema extract-safari-cookies.py
 * produces, so every downstream consumer (cookie-loader.js,
 * recover-wsj-subscriber.js, check-cookie-health.js) needs no changes.
 *
 * Usage:
 *   node scripts/wsj-otp-login.js
 *   node scripts/wsj-otp-login.js --push   # also push cookies to the
 *                                           # WSJ_COOKIES GitHub secret so
 *                                           # CI workflows pick them up
 *                                           # (task #845 — the local file
 *                                           # never reaches CI otherwise)
 *
 * Requires: WSJ_USER (or WSJ_EMAIL) in the shell env, and
 * ~/.claude/bin/gmail on PATH (read-only IMAP helper) to fetch the code.
 * Local only — do not run in CI (WSJ blocks CI IPs; this also needs a
 * live inbox to poll). --push requires `gh` CLI authenticated against
 * thomaspryor/Broadwayscore.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { pushCookieSecretWithMeta } = require('./lib/otp-login-helpers');

const args = process.argv.slice(2);
if (args.some(a => a === '--help' || a === '-h' || a.startsWith('--help='))) {
  console.log('Usage: node scripts/wsj-otp-login.js [--push]');
  console.log('');
  console.log('Logs into WSJ via email one-time-passcode (bypasses the Dow Jones SSO');
  console.log('anti-bot check that fake-rejects passwords from automated browsers) and');
  console.log('writes fresh cookies to data/cookies/wsj.json.');
  console.log('');
  console.log('Requires WSJ_USER or WSJ_EMAIL in the environment, and a working');
  console.log('~/.claude/bin/gmail (read-only IMAP) to retrieve the passcode email.');
  console.log('');
  console.log('--if-older-than-days=N  Do nothing while the last refresh is younger than N days');
  console.log('         (the daily launchd run: a failed day is simply tried again the next).');
  console.log('--push   Also push the fresh cookies to the WSJ_COOKIES GitHub secret');
  console.log('         (requires authenticated `gh` CLI) so CI workflows that read');
  console.log('         cookies via cookie-loader.js pick up the fresh session.');
  process.exit(0);
}

const shouldPush = args.includes('--push');
const maxAgeArg = args.find(a => a.startsWith('--if-older-than-days='));
const maxAgeDays = maxAgeArg ? Number(maxAgeArg.split('=')[1]) : null;
if (maxAgeArg && !(maxAgeDays > 0)) {
  console.error(`ERROR: ${maxAgeArg} needs a number of days above 0.`);
  process.exit(1);
}

const PROJECT_ROOT = path.join(__dirname, '..');
const COOKIE_DIR = path.join(PROJECT_ROOT, 'data', 'cookies');
const COOKIE_PATH = path.join(COOKIE_DIR, 'wsj.json');
const META_PATH = path.join(COOKIE_DIR, '_extracted-at.json');
const { isAlreadyLoggedIn, WSJ_WALLED_PROBE_URL, WSJ_WALLED_MIN_BODY } = require('./lib/wsj-login-state');
const { loadProbe } = require('./lib/cookie-browser-probe');
const { withCrashRetry, logCrashReason } = require('./lib/browser-crash-retry');
const { refreshDue, codeAllowed } = require('./lib/wsj-otp-freshness');

// Keep the jar being replaced in data/cookies/_prev/ (same rollback spot
// renew-cookies.js backupJar uses; the extractor never bundles that dir).
function backupPreviousJar() {
  try {
    if (!fs.existsSync(COOKIE_PATH)) return;
    const dir = path.join(COOKIE_DIR, '_prev');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(COOKIE_PATH, path.join(dir, 'wsj.json'));
  } catch (e) {
    console.warn(`[backup] wsj: could not keep the previous jar (${e.message})`);
  }
}

// BRO-7171 plan item 8: the outlet's shared persistent profile (outside /tmp,
// shared with renew-cookies.js and the recover scripts). claimProfile() takes
// the renew lock and migrates the old /tmp profile once.
const claimProfile = () => require('./lib/cookie-renew').claimOutletProfile('wsj', { legacy: ['/tmp/wsj-otp-browser-profile', '/tmp/wsj-recovery-browser-profile', '/tmp/wsj-browser-profile'] }).dir;

// Reuses the shared ~/.claude/bin/gmail helper (read-only IMAP wrapper around
// the email worker's GMAIL_ADDRESS/GMAIL_APP_PASSWORD in
// ~/.claude-email-worker/.env) rather than hand-rolling IMAP — same infra
// every other session uses to read the owner's inbox.
//
// `after:<epochSeconds>` is a real Gmail search operator (X-GM-RAW), applied
// server-side by Gmail itself — not a client-side filter — so a stale email
// from an earlier login attempt can never be returned. Without this, a
// request that reuses WSJ's own OTP (observed live 2026-08-02: a second
// login shortly after a manual one got back the IDENTICAL 8-digit code —
// some OTP backends resend rather than reissue within the validity window)
// would be indistinguishable from a genuinely fresh unread one, and the
// script would falsely "succeed" without proving the read-the-email step
// actually works end to end.
function getOtpCode(sinceEpochSeconds) {
  const searchOut = execSync(
    `${process.env.HOME}/.claude/bin/gmail search "from:(dowjones.com) after:${sinceEpochSeconds}" --days 1 --limit 3 --folder INBOX`,
    { encoding: 'utf8' }
  );
  const uidMatch = searchOut.match(/uid=(\d+)/);
  if (!uidMatch) return null;

  const body = execSync(`${process.env.HOME}/.claude/bin/gmail read ${uidMatch[1]}`, { encoding: 'utf8' });
  const codeMatch = body.match(/>\s*(\d{6,8})\s*<\/h2>/) || body.match(/passcode is:[\s\S]{0,100}?(\d{6,8})/i);
  return codeMatch ? codeMatch[1] : null;
}

async function requestAndSubmitOtp(page, email, onRequest) {
  const emailField = page.getByRole('textbox', { name: /email or username/i });
  await emailField.fill(email);

  const otpButton = page.getByRole('button', { name: /send one-time passcode/i });
  if (!(await otpButton.count())) {
    throw new Error('Send One-Time Passcode button not found — WSJ login page layout may have changed, or a CAPTCHA is blocking the form');
  }
  // Cutoff captured BEFORE the click — every downstream Gmail search is
  // anchored to this instant, so it is structurally impossible to pick up
  // an email that predates this specific OTP request.
  const requestedAtEpochSec = Math.floor(Date.now() / 1000) - 30; // small backdate to absorb clock skew, never enough to reach a prior code's email
  onRequest(); // only now: a page that breaks before the click has asked for nothing
  await otpButton.click();

  console.log(`OTP requested at epoch ${requestedAtEpochSec}. Polling Gmail for a NEWER code (up to 90s)...`);
  let code = null;
  for (let attempt = 0; attempt < 18 && !code; attempt++) {
    await page.waitForTimeout(5000);
    try {
      code = getOtpCode(requestedAtEpochSec);
    } catch (e) {
      // gmail helper transient error (e.g. pool saturated) — keep polling
    }
    if (!code) console.log(`  ...no code yet (attempt ${attempt + 1}/18)`);
  }
  if (!code) throw new Error('Could not retrieve a fresh WSJ OTP code from Gmail after 90s');
  console.log('Got the one-time code.'); // never the code itself: this log is a plain file in /tmp

  const otpField = page.getByRole('textbox', { name: /one time passcode/i });
  await otpField.fill(code);

  const submitButton = page.getByRole('button', { name: /submit/i });
  if (await submitButton.count()) {
    await submitButton.click();
  } else {
    await otpField.press('Enter');
  }

  // Dow Jones SSO now interposes a "Create Passkey / Not now" screen after
  // the code is accepted (seen 2026-10-18); without dismissing it the page
  // never leaves dowjones.com and the wait below times out.
  const notNow = page.getByRole('button', { name: /^not now$/i }).first();
  try {
    await notNow.waitFor({ state: 'visible', timeout: 15000 });
    console.log('Dismissing passkey prompt ("Not now")...');
    await notNow.click();
  } catch {
    // No passkey prompt this time — the redirect wait below covers it.
  }

  await page.waitForFunction(
    () => !window.location.hostname.includes('dowjones.com'),
    { timeout: 20000 }
  );
  console.log(`Login complete. Landed on: ${page.url()}`);
}

function readMeta() {
  try { return JSON.parse(fs.readFileSync(META_PATH, 'utf8')); } catch { return {}; }
}

function writeMeta(meta) {
  fs.mkdirSync(path.dirname(META_PATH), { recursive: true });
  fs.writeFileSync(META_PATH, JSON.stringify(meta, null, 2) + '\n');
}

async function main() {
  const email = process.env.WSJ_USER || process.env.WSJ_EMAIL;
  if (!email) {
    console.error('ERROR: WSJ_USER or WSJ_EMAIL not set in environment.');
    process.exit(1);
  }

  if (maxAgeDays) {
    const due = refreshDue(readMeta().wsj, maxAgeDays); // no record: refresh
    if (!due.due) {
      console.log(`${new Date().toISOString()} WSJ sign-in refreshed ${due.ageDays.toFixed(1)} days ago (limit ${maxAgeDays}); nothing to do.`);
      return false;
    }
  }

  console.log(`${new Date().toISOString()} Logging into WSJ as ${email} via one-time passcode...`);

  const { chromium } = require('playwright');
  const launchOpts = {
    headless: false,
    viewport: { width: 1280, height: 900 },
    args: ['--disable-blink-features=AutomationControlled'],
    ignoreDefaultArgs: ['--enable-automation'],
    locale: 'en-US',
    timezoneId: 'America/New_York',
  };

  // A crashed tab gets a fresh browser, unless a one-time code was already asked for.
  const run = { codeRequested: false };
  return withCrashRetry(() => refreshOnce({ chromium, launchOpts, email, run }), { mayRetry: () => !run.codeRequested });
}

/** One browser, one sign-in check. Returns true when only the GitHub push failed. */
async function refreshOnce({ chromium, launchOpts, email, run }) {
  let pushFailed = false;
  // BRO-8870: claim first; EPROFILEBUSY aborts instead of relaunching unlocked.
  const context = await require('./lib/wsj-launch-context').launchWsjContext({ chromium, claim: claimProfile, launchOpts, launch: (d, o) => chromium.launchPersistentContext(d, o) });

  await logCrashReason(context);
  const page = context.pages()[0] || (await context.newPage());

  try {
    console.log('Navigating to WSJ login...');
    await page.goto('https://accounts.wsj.com/login', { waitUntil: 'domcontentloaded', timeout: 30000 });
    // Let the page settle into one of its two end states before deciding:
    // the email box (logged out) or a redirect to wsj.com (logged in). A
    // fixed sleep raced slow client-side redirects (BRO-8869 review).
    await Promise.race([
      page.getByRole('textbox', { name: /email or username/i }).waitFor({ state: 'visible', timeout: 20000 }),
      page.waitForURL((u) => /(^|\.)wsj\.com$/.test(u.hostname) && !/^accounts\./.test(u.hostname), { timeout: 20000 }),
    ]).catch(() => { /* neither: fall through, OTP path reports the real error */ });
    await page.waitForTimeout(1000);

    // BRO-8869: when the persistent profile is still logged in, WSJ redirects
    // /login straight to www.wsj.com and the email box never renders. The old
    // flow timed out on fill() and exited FATAL without exporting the valid
    // session it already had, so WSJ_COOKIES went stale while the browser
    // was logged in. Detect that state and go straight to cookie export.
    const alreadyLoggedIn = isAlreadyLoggedIn(page.url(), await context.cookies());
    if (alreadyLoggedIn) {
      console.log(`Already logged in (landed on ${page.url()}); skipping one-time passcode and exporting the existing session.`);
    } else {
      // The daily run may ask for one code a week: a sign-in that keeps failing must not mail
      // one every morning. A profile that is still signed in never gets here.
      if (maxAgeDays && !codeAllowed(readMeta().wsjCodeRequestedAtUnix)) {
        throw new Error('signed out, and a one-time code was already asked for in the last 7 days; not asking again yet');
      }
      await requestAndSubmitOtp(page, email, () => {
        run.codeRequested = true;
        writeMeta({ ...readMeta(), wsjCodeRequestedAtUnix: Math.floor(Date.now() / 1000) });
      });
    }

    // BRO-8869 review: a redirect plus a session cookie names a candidate
    // session, not a subscriber one (revoked server-side, wrong account, no
    // entitlement). Prove it by reading a walled review in this same context
    // before anything is saved or pushed; same floor verify-cookie-login.js
    // uses for wsj.
    const probe = { url: WSJ_WALLED_PROBE_URL, minBody: WSJ_WALLED_MIN_BODY };
    const check = await loadProbe(context, probe, { waitMs: 5000 });
    if (check.body.length < probe.minBody) {
      throw new Error(`walled WSJ review read only ${check.body.length} chars (floor ${probe.minBody}) after ${alreadyLoggedIn ? 'reusing the profile session' : 'OTP login'}; cookies NOT saved`);
    }
    console.log(`Walled probe: subscriber access confirmed (${check.body.length} chars).`);

    const allCookies = await context.cookies();
    const wsjCookies = allCookies.filter(
      c => c.domain.includes('wsj.com') || c.domain.includes('dowjones.com')
    );

    if (wsjCookies.length === 0) {
      throw new Error('No wsj.com/dowjones.com cookies found after login — something went wrong');
    }

    const httpOnlyCount = wsjCookies.filter(c => c.httpOnly).length;
    console.log(`Captured ${wsjCookies.length} cookies (${httpOnlyCount} httpOnly).`);
    if (httpOnlyCount === 0) {
      console.log('WARNING: zero httpOnly cookies captured — login likely did not fully complete.');
    }

    fs.mkdirSync(COOKIE_DIR, { recursive: true });
    backupPreviousJar();
    fs.writeFileSync(COOKIE_PATH, JSON.stringify(wsjCookies, null, 2) + '\n');

    const nowIso = new Date().toISOString();
    const meta = readMeta();
    meta.wsj = {
      extractedAt: nowIso,
      extractedAtUnix: Math.floor(Date.now() / 1000),
      method: alreadyLoggedIn ? 'reused-session' : 'otp-login',
      // Set before the push and cleared after it, so a run killed in between is tried again
      // tomorrow instead of in 25 days. A run without --push leaves an owed push owed.
      ...(shouldPush || (meta.wsj && meta.wsj.pushPending) ? { pushPending: true } : {}),
    };
    writeMeta(meta);

    console.log(`Wrote ${wsjCookies.length} cookies to ${COOKIE_PATH}`);

    const { pushPending: _p, ...pushed } = meta.wsj;
    if (shouldPush && pushCookiesToGitHubSecret(wsjCookies, pushed)) {
      meta.wsj = pushed;
      writeMeta(meta);
    } else if (shouldPush) {
      // Login + local write already succeeded above — a push failure here
      // is a distinct, secondary problem (network/gh-auth), not a login
      // failure. Don't throw: that would make main()'s catch print "FATAL"
      // and exit 1, masking a successful cookie refresh behind what reads
      // as a total failure (the on-call/launchd-log confusion extract-
      // safari-cookies.py avoids by catching per-secret push errors too).
      pushFailed = true;
    }
  } finally {
    // A crashed browser can fail to close; that must not hide the real error.
    await context.close().catch(() => {});
  }

  return pushFailed;
}

// Mirrors extract-safari-cookies.py's --push pattern (base64-encoded JSON
// piped into `gh secret set`) but for the single WSJ_COOKIES secret that
// cookie-loader.js's tier-2 individual-env-var fallback already reads —
// bundling WSJ into a COOKIES_BUNDLE_* slot isn't a fit here since those
// bundles are rebuilt from ALL outlets at once by extract-safari-cookies.py,
// not incrementally by a single-outlet script. Returns false (not throw) on
// failure so a push hiccup can't masquerade as a login failure — see caller.
//
// Delegates to the shared pushCookieSecretWithMeta() helper (task #897) so
// #850/#876's OTP-login outlets inherit this WSJ_COOKIES_META companion-push
// behavior instead of re-deriving it — without it cookie-loader.js's
// selectFresherCookieTier() has no way to know this secret is newer than a
// stale COOKIES_BUNDLE_* wsj entry, and the bundle silently wins forever
// (task #881).
function pushCookiesToGitHubSecret(cookies, meta) {
  const result = pushCookieSecretWithMeta('WSJ_COOKIES', cookies, meta, {
    repo: 'thomaspryor/Broadwayscore',
  });
  return result.cookiesPushed;
}

// Nothing read this job's log or exit code, so a failed refresh stayed unseen (BRO-10500).
// Only the scheduled run reports: a person running it by hand sees the error.
async function reportFailure(err) {
  if (!maxAgeDays) return;
  try {
    await require('./lib/owner-alert-router').routeAlert({
      conditionKey: 'wsj-cookie-refresh:failed',
      disposition: 'digest',
      title: 'WSJ sign-in refresh failed on the Mac',
      description: `scripts/wsj-otp-login.js: ${String((err && err.message) || err).split('\n')[0]}. It tries again tomorrow at 9 AM. Log: /tmp/wsj-cookie-refresh.log`,
      url: 'https://github.com/thomaspryor/Broadwayscore/blob/main/scripts/wsj-otp-login.js',
    });
  } catch (e) {
    console.error(`[alert] failed: ${e.message}`);
  }
}

main()
  .then(pushFailed => {
    console.log('Done.');
    if (!pushFailed && maxAgeDays) {
      try { require('./lib/owner-alert-router').resolveCondition('wsj-cookie-refresh:failed'); } catch (e) { console.error(`[alert] resolve failed: ${e.message}`); }
    }
    if (pushFailed) process.exit(2); // login+local write OK, secret push failed — distinct from FATAL
  })
  .catch(async err => {
    console.error('FATAL:', err.message);
    await reportFailure(err);
    process.exit(1);
  });
