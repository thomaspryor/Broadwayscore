import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { pickExecutable, launchExtras, CLOUD_CHROMIUM } = require('../../scripts/lib/playwright-exe.js');

test('bundled browser present: no override', () => {
  assert.equal(pickExecutable({ bundled: '/a/chrome', exists: () => true }), null);
});
test('bundled browser missing, cloud chromium present: override', () => {
  assert.equal(pickExecutable({ bundled: '/a/chrome', exists: (p) => p === CLOUD_CHROMIUM }), CLOUD_CHROMIUM);
});
test('both missing: no override', () => {
  assert.equal(pickExecutable({ bundled: '/a/chrome', exists: () => false }), null);
});
test('launchExtras survives a chromium whose executablePath throws', () => {
  const r = launchExtras({ executablePath() { throw new Error('nope'); } });
  assert.ok(r.executablePath === undefined || r.executablePath === CLOUD_CHROMIUM);
  assert.deepEqual(Object.keys(r).filter((k) => k !== 'executablePath'), []);
});

// BRO-8841: the Mac nightly lost 4 subscriber reviews to "Executable doesn't exist ... chromium-1234".
test('needsBrowserInstall: only a Mac outside CI with the pinned build and no fallback missing', () => {
  const { needsBrowserInstall } = require('../../scripts/lib/playwright-exe');
  const none = () => false;
  const bundled = '/Users/x/Library/Caches/ms-playwright/chromium-1234/chrome';
  assert.equal(needsBrowserInstall({ bundled, exists: none, platform: 'darwin', env: {} }), true);
  assert.equal(needsBrowserInstall({ bundled, exists: (p) => p === bundled, platform: 'darwin', env: {} }), false, 'already installed');
  assert.equal(needsBrowserInstall({ bundled, exists: none, platform: 'linux', env: {} }), false, 'linux/cloud never installs');
  assert.equal(needsBrowserInstall({ bundled, exists: none, platform: 'darwin', env: { CI: 'true' } }), false, 'CI has its own setup step');
  assert.equal(needsBrowserInstall({ bundled, exists: none, platform: 'darwin', env: { PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' } }), false);
  assert.equal(needsBrowserInstall({ bundled: null, exists: none, platform: 'darwin', env: {} }), false);
});
