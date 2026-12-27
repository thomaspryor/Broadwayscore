import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const loader = require('ts-node').register({
  skipProject: true,
  transpileOnly: true,
  compilerOptions: { module: 'Node16', moduleResolution: 'Node16', target: 'ES2022' },
});
const { trackPromoClick } = require('../../src/lib/promo-tracking');
loader.enabled(false);

for (const [placement, sdkLoaded] of [
  ['homepage_above_fold_fantasy_draft', true],
  ['homepage_tony_winning_below_btc', true],
  ['tony_predictions_mid_btc', false],
]) {
  test(`${placement} emits one event with SDK ${sdkLoaded ? 'loaded' : 'absent'}`, () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const events = [];
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {
      location: { href: 'https://broadwayscorecard.com/' },
      posthog: sdkLoaded ? {
        get_distinct_id: () => 'visitor-1',
        capture: (event, properties) => events.push({ event, properties, timestamp: new Date().toISOString() }),
      } : undefined,
    } });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
      sendBeacon: (_url, body) => { events.push(JSON.parse(body)); return true; },
    } });
    try {
      trackPromoClick(placement, { variant: 'featured_spot' });
      assert.equal(events.length, 1, 'one click must produce one delivery');
      assert.equal(events[0].event, 'promo_click');
      assert.equal(events[0].properties.placement, placement);
      assert.equal(events[0].properties.distinct_id, sdkLoaded ? 'visitor-1' : 'anonymous');
      assert.equal(events[0].properties.variant, 'featured_spot');
    } finally {
      delete globalThis.window;
      delete globalThis.navigator;
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
      if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });
}
