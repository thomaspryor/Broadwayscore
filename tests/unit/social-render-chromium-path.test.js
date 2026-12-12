// BRO-9117: run.js --dry-run failed in cloud containers because the pinned Playwright
// build is absent there; render.js must fall back to the preinstalled Chromium.
const test = require('node:test');
const assert = require('node:assert');
const { chromiumPath } = require('../../scripts/social-autopost/render.js');

const CLOUD = '/opt/pw-browsers/chromium';
const pinned = () => '/pinned/chrome';

test('SOCIAL_CHROMIUM_PATH always wins', () => {
  assert.strictEqual(chromiumPath({ SOCIAL_CHROMIUM_PATH: '/x' }, () => true, pinned), '/x');
});
test('pinned Playwright build present: use Playwright default', () => {
  assert.strictEqual(chromiumPath({}, p => p === '/pinned/chrome' || p === CLOUD, pinned), undefined);
});
test('pinned build missing, cloud Chromium present: use the cloud one', () => {
  assert.strictEqual(chromiumPath({}, p => p === CLOUD, pinned), CLOUD);
});
test('neither present: leave it to Playwright (its own error names the problem)', () => {
  assert.strictEqual(chromiumPath({}, () => false, pinned), undefined);
});
test('executablePath() throwing is treated as missing', () => {
  assert.strictEqual(chromiumPath({}, p => p === CLOUD, () => { throw new Error('no'); }), CLOUD);
});
