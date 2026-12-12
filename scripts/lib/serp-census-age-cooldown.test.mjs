// BRO-8932: age-tiered census cooldown. Requires the real function.
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { censusCooldownHoursFor, shouldRunSerpCensus } = require('./serp-review-census');
const now = Date.parse('2026-12-07T12:00:00Z');
const open = (d) => ({ openingDate: new Date(now - d * 864e5).toISOString().slice(0, 10), status: 'open' });
assert.strictEqual(censusCooldownHoursFor(open(1), now), 6);
assert.strictEqual(censusCooldownHoursFor(open(2), now), 6);
assert.strictEqual(censusCooldownHoursFor(open(5), now), 12);
assert.strictEqual(censusCooldownHoursFor(open(10), now), 24);
assert.strictEqual(censusCooldownHoursFor(open(18), now), 24);
assert.strictEqual(censusCooldownHoursFor(open(20), now), 6); // final sweep before the window closes
assert.strictEqual(censusCooldownHoursFor({}, now), 6);
// an old show censused 10h ago must not run; a fresh show 10h ago must
const last = new Date(now - 10 * 36e5).toISOString();
assert.strictEqual(shouldRunSerpCensus({ inWindow: true, lastRunAt: last, now, cooldownHours: censusCooldownHoursFor(open(12), now) }), false);
assert.strictEqual(shouldRunSerpCensus({ inWindow: true, lastRunAt: last, now, cooldownHours: censusCooldownHoursFor(open(1), now) }), true);
// exact tier boundaries (BRO-8932 skeptic): midnight anchor, so age is exact in days
const mid = Date.parse('2026-12-07T00:00:00Z');
const at = (d, extraMs = 0) => ({ openingDate: new Date(mid - d * 864e5).toISOString().slice(0, 10), status: 'open' });
const f = (d, extraMs = 0) => censusCooldownHoursFor(at(d), mid + extraMs);
assert.strictEqual(f(3), 6);        // exactly 3d: still fastest tier
assert.strictEqual(f(3, 1), 12);    // just past 3d
assert.strictEqual(f(4), 12);
assert.strictEqual(f(7), 12);       // exactly 7d
assert.strictEqual(f(7, 1), 24);
assert.strictEqual(f(19), 24);      // exactly 19d
assert.strictEqual(f(19, 1), 6);    // final sweep starts
assert.strictEqual(f(20), 6);
assert.strictEqual(f(21), 6);
console.log('census age cooldown: ok');
