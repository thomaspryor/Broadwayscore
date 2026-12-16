// BRO-9465: theupcoming's /feed/ holds 10 all-category items; reviews scroll off before a poll.
// The first pass must read the theatre-category feed with depth. Fails if the config is reverted.
import test from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const { OUTLET_STRATEGY_CONFIG } = createRequire(import.meta.url)('../outlet-listing-poller.js');

test('theupcoming reads the theatre category feed plus deeper pages', () => {
  const c = OUTLET_STRATEGY_CONFIG.theupcoming;
  assert.strictEqual(c.strategy, 'rss');
  assert.match(c.url, /\/category\/theatre\/feed\/$/);
  const extra = (c.extraUrls || []).map(u => (typeof u === 'string' ? u : u.url));
  assert.ok(extra.some(u => /category\/theatre\/feed\/\?paged=2/.test(u)), 'needs page 2');
});
