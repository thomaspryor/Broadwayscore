import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { seoStalenessResult, STALE_ERROR_HOURS } = require('./seo-health-staleness.js');
const now = Date.parse('2026-12-09T00:00:00Z');
const hoursAgo = (iso) => (now - Date.parse(iso)) / 3600000;
const fmt = (h) => `${Math.round(h / 24)}d`;

test('fresh data (3 days) is not flagged', () => {
  assert.equal(seoStalenessResult({ lastChecked: '2026-12-06T00:00:00Z' }, hoursAgo, fmt), null);
});
test('11 days old is a critical (error), not a warn', () => {
  const r = seoStalenessResult({ lastChecked: '2026-11-28T00:00:00Z' }, hoursAgo, fmt);
  assert.equal(r.status, 'error');
  assert.match(r.message, />10d/);
});
test('exactly 10 days is still allowed, 10d + 1h is not', () => {
  assert.equal(STALE_ERROR_HOURS, 240);
  assert.equal(seoStalenessResult({ lastChecked: '2026-11-29T00:00:00Z' }, hoursAgo, fmt), null);
  assert.equal(seoStalenessResult({ lastChecked: '2026-11-28T23:00:00Z' }, hoursAgo, fmt).status, 'error');
});
test('missing timestamp is an error', () => {
  assert.equal(seoStalenessResult({}, hoursAgo, fmt).status, 'error');
});
test('health-check.js uses the helper instead of its own 14-day warn', () => {
  const src = fs.readFileSync(new URL('../health-check.js', import.meta.url), 'utf8');
  assert.match(src, /seoStalenessResult\(/);
  assert.doesNotMatch(src, /Last SEO check \$\{formatAge\(age\)\} ago \(>14d\)/);
});

import { createRequire as _cr } from 'node:module';
test('unparseable timestamp is an error, not fresh', () => {
  const { seoStalenessResult } = _cr(import.meta.url)('./seo-health-staleness.js');
  assert.equal(seoStalenessResult({ timestamp: 'garbage' }, () => NaN, String).status, 'error');
});
test('health-check keeps an age for the healthy message', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../health-check.js', import.meta.url), 'utf8');
  const i = src.indexOf("seoStalenessResult(data");
  assert.match(src.slice(i, i + 400), /const age = hoursAgo\(/);
});
