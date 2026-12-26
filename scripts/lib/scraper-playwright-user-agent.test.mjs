// BRO-7756: headless Chromium's default User-Agent contains "HeadlessChrome".
// bachtrack.com answers that UA with a 175-byte 403 (2026-12), so the free
// Playwright tier read as a challenge page and the Matthew Bourne's Cinderella
// review stayed uncaptured. fetchWithPlaywright must hand every page it opens a
// desktop Chrome UA. A fake chromium records the options the scraper passes;
// with the fix reverted (newPage() with no options) the first assertion fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const scraper = require('./scraper.js');

function fakeChromium(seen) {
  const page = {
    goto: async () => {},
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    content: async () => '<html><body><article>' + 'review text '.repeat(200) + '</article></body></html>',
    url: () => 'https://example.test/review',
    close: async () => {},
    evaluate: async () => null,
    $: async () => null,
    $$: async () => [],
    locator: () => ({ first: () => ({ count: async () => 0, isVisible: async () => false }) }),
    frames: () => [],
    mainFrame: () => ({}),
  };
  return {
    launch: async () => ({
      newPage: async (opts) => { seen.push({ via: 'newPage', opts }); return page; },
      newContext: async (opts) => {
        seen.push({ via: 'newContext', opts });
        return { addCookies: async () => {}, newPage: async () => page, close: async () => {} };
      },
      close: async () => {},
      isConnected: () => true,
    }),
  };
}

test('every scraper Playwright page gets a non-headless desktop Chrome UA', async () => {
  const seen = [];
  scraper.__setChromiumForTest(fakeChromium(seen));
  try {
    await scraper.fetchWithPlaywright('https://example.test/review', { skipConsentDismiss: true, fast: true });
  } finally {
    await scraper.cleanup();
  }
  assert.ok(seen.length >= 1, 'the fake browser opened a page');
  for (const { via, opts } of seen) {
    const ua = opts && opts.userAgent;
    assert.ok(ua, `${via} was called without a userAgent, so Chromium sends "HeadlessChrome"`);
    assert.doesNotMatch(ua, /headless/i, `${via} userAgent still advertises headless: ${ua}`);
    assert.match(ua, /Chrome\/\d+/);
  }
});

test('playwrightPageOptions UA is a desktop Chrome string', () => {
  const { userAgent } = scraper.playwrightPageOptions();
  assert.match(userAgent, /^Mozilla\/5\.0 \(Macintosh;.*Chrome\/\d+/);
  assert.doesNotMatch(userAgent, /headless/i);
});
