// BRO-10500: the WSJ sign-in refresh ran once a month, so one crashed Chrome tab on 2027-01-01
// would have left it undone until Feb 1, with nothing reading its log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isBrowserCrash, withCrashRetry } = require('../../scripts/lib/browser-crash-retry.js');
const { refreshDue, codeAllowed } = require('../../scripts/lib/wsj-otp-freshness.js');
const ROOT = path.join(import.meta.dirname, '..', '..');
const quiet = { waitMs: 1, log: () => {} };
const CRASH = 'page.goto: Page crashed\nCall log:\n  - navigating to "https://accounts.wsj.com/login"';

/** An attempt that fails with the given errors in turn, then returns 'ok'. */
const script = (...errors) => { const a = async () => { a.runs++; if (errors.length) throw new Error(errors.shift()); return 'ok'; }; a.runs = 0; return a; };

test('a crashed tab gets a new browser, up to three in all', async () => {
  const once = script(CRASH);
  assert.equal(await withCrashRetry(once, quiet), 'ok');
  assert.equal(once.runs, 2);
  const always = script(CRASH, CRASH, CRASH, CRASH);
  await assert.rejects(withCrashRetry(always, quiet), /Page crashed/);
  assert.equal(always.runs, 3);
});

test('the site\'s own answer is never retried, nor a crash after a code was asked for', async () => {
  for (const m of ['Could not retrieve a fresh WSJ OTP code from Gmail after 90s', 'walled WSJ review read only 400 chars', 'page.goto: Timeout 30000ms exceeded']) {
    const a = script(m);
    await assert.rejects(withCrashRetry(a, quiet));
    assert.equal(a.runs, 1, m);
    assert.equal(isBrowserCrash(new Error(m)), false, m);
  }
  const a = script(CRASH);
  await assert.rejects(withCrashRetry(a, { ...quiet, mayRetry: () => false }));
  assert.equal(a.runs, 1);
});

test('the daily run skips a fresh refresh and takes an old, missing or unpushed one', () => {
  const now = 1_800_000_000;
  const meta = (days, extra) => ({ extractedAtUnix: now - days * 86400, method: 'otp-login', ...extra });
  assert.equal(refreshDue(meta(3), 25, now).due, false);
  assert.equal(refreshDue(meta(24.7), 25, now).due, false);
  assert.equal(refreshDue(meta(25), 25, now).due, true);
  assert.equal(refreshDue(meta(3, { pushPending: true }), 25, now).due, true);
  assert.equal(refreshDue(null, 25, now).due, true);
  assert.equal(refreshDue(meta(3, { method: undefined }), 25, now).due, true);
});

test('the daily run asks for at most one code a week', () => {
  const now = 1_800_000_000;
  assert.equal(codeAllowed(undefined, now), true);
  assert.equal(codeAllowed(now - 86400, now), false);
  assert.equal(codeAllowed(now - 8 * 86400, now), true);
});

test('the job is scheduled every day with the age limit, and the script uses the retry', () => {
  const plist = fs.readFileSync(path.join(ROOT, 'scripts/launchd/com.broadwayscore.wsj-cookie-refresh.plist'), 'utf8');
  const when = plist.slice(plist.indexOf('<key>StartCalendarInterval</key>')).split('</dict>')[0];
  assert.doesNotMatch(when, /<key>(Day|Month|Weekday)<\/key>/);
  assert.match(plist, /wsj-otp-login\.js --push --if-older-than-days=25</);
  assert.match(fs.readFileSync(path.join(ROOT, 'scripts/wsj-otp-login.js'), 'utf8'), /withCrashRetry\(\(\) => refreshOnce\(/);
});
