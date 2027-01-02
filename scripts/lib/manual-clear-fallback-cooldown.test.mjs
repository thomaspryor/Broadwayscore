import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isInFallbackCooldown, COOLDOWN_MS, MAX_BACKOFF_MS } = require('./manual-clear-fallback-cooldown.js');
const { getBestTextForScoring } = require('./text-quality.js');

const NOW = new Date('2026-07-26T12:00:00Z').getTime();

test('no failure recorded → not in cooldown', () => {
  assert.equal(isInFallbackCooldown({}, NOW), false);
  assert.equal(isInFallbackCooldown(null, NOW), false);
});

test('recent failure (1st attempt) → in cooldown for 24h', () => {
  const failedAt = new Date(NOW - 60 * 60 * 1000).toISOString(); // 1h ago
  assert.equal(isInFallbackCooldown({ manualClearFallbackFailedAt: failedAt, manualClearFallbackAttempts: 1 }, NOW), true);
});

test('failure past the 24h window (1st attempt) → cooldown elapsed', () => {
  const failedAt = new Date(NOW - COOLDOWN_MS - 1000).toISOString();
  assert.equal(isInFallbackCooldown({ manualClearFallbackFailedAt: failedAt, manualClearFallbackAttempts: 1 }, NOW), false);
});

test('repeated failures back off further (3rd attempt still cooling at 24h)', () => {
  const failedAt = new Date(NOW - COOLDOWN_MS - 1000).toISOString(); // >24h ago
  // 3 attempts → 72h backoff, so still cooling despite being past the base 24h window.
  assert.equal(isInFallbackCooldown({ manualClearFallbackFailedAt: failedAt, manualClearFallbackAttempts: 3 }, NOW), true);
});

test('backoff caps at MAX_BACKOFF_MS regardless of attempt count', () => {
  const failedAt = new Date(NOW - MAX_BACKOFF_MS - 1000).toISOString();
  assert.equal(isInFallbackCooldown({ manualClearFallbackFailedAt: failedAt, manualClearFallbackAttempts: 999 }, NOW), false);
});

test('malformed timestamp is treated as not in cooldown (fail open)', () => {
  assert.equal(isInFallbackCooldown({ manualClearFallbackFailedAt: 'not-a-date' }, NOW), false);
});

test('abandoned file stays in cooldown forever, even long past any backoff window', () => {
  const failedAt = new Date(NOW - MAX_BACKOFF_MS - 365 * 24 * 60 * 60 * 1000).toISOString(); // 1yr+ ago
  assert.equal(
    isInFallbackCooldown(
      { manualClearFallbackFailedAt: failedAt, manualClearFallbackAttempts: 5, manualClearFallbackAbandoned: true },
      NOW
    ),
    true
  );
});

test('a failure caused only by a flag that has since been cleared no longer blocks scoring (BRO-10429)', () => {
  const gaveUp = {
    fullText: 'An invented review body.',
    manualClearFallbackFailedAt: new Date(NOW - 1000).toISOString(),
    manualClearFallbackAttempts: 5,
    manualClearFallbackAbandoned: true,
  };
  for (const flag of ['misattributedFullText', 'wrongShow', 'wrongProduction', 'showNotMentioned']) {
    const d = { ...gaveUp, manualClearFallbackFailureReason: getBestTextForScoring({ [flag]: true, fullText: gaveUp.fullText }).reasoning };
    assert.match(d.manualClearFallbackFailureReason, new RegExp(flag));
    assert.equal(isInFallbackCooldown({ ...d, [flag]: false }, NOW), false, `${flag} cleared`);
    assert.equal(isInFallbackCooldown(d, NOW), false, `${flag} removed`);
    assert.equal(isInFallbackCooldown({ ...d, [flag]: true }, NOW), true, `${flag} still set`);
    assert.equal(isInFallbackCooldown({ ...d, fullText: null }, NOW), true, 'no body to read');
  }
  assert.equal(isInFallbackCooldown({ ...gaveUp, manualClearFallbackFailureReason: 'no_score_produced' }, NOW), true);
});
