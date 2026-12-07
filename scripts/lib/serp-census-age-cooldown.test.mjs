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
console.log('census age cooldown: ok');
