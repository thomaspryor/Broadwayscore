// BRO-8865 (cousins of BRO-8640/BRO-2836): publishDate must go through toDateMs, never a raw
// Date.parse/new Date, so an ordinal date ("April 11th, 2024") is not silently NaN.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const RAW = /(new Date|Date\.parse)\((String\()?[\w.?]*publishDate\b/;

function rawHits(file) {
  return fs.readFileSync(path.join(SCRIPTS, file), 'utf8').split('\n')
    .map((l, i) => [l, i + 1])
    .filter(([l]) => RAW.test(l) && !/^\s*(\/\/|\*)/.test(l) && !/BRO-2836-ok/.test(l))
    .map(([, n]) => `${file}:${n}`);
}

test('collect-outlet-reviews.js and outlet-listing-poller.js have no raw publishDate parse', () => {
  for (const f of ['collect-outlet-reviews.js', 'outlet-listing-poller.js']) {
    const src = fs.readFileSync(path.join(SCRIPTS, f), 'utf8');
    assert.match(src, /require\('\.\/lib\/date-utils'\)/, `${f} must import toDateMs`);
    assert.deepEqual(rawHits(f), [], `${f}: use toDateMs`);
  }
});

test('no top-level scripts/*.js parses publishDate raw', () => {
  const bad = fs.readdirSync(SCRIPTS).filter((f) => f.endsWith('.js')).flatMap(rawHits);
  assert.deepEqual(bad, [], 'use toDateMs from scripts/lib/date-utils: ' + bad.join(', '));
});

test('publishWindowVerdict: ordinal publishDate inside the window is accepted like ISO', () => {
  const { publishWindowVerdict } = require('../collect-outlet-reviews.js');
  const window = { dateMin: new Date('2024-04-01'), dateMax: new Date('2024-05-01'), requireDate: true };
  assert.equal(publishWindowVerdict('2024-04-11', window), null);
  assert.equal(publishWindowVerdict('April 11th, 2024', window), null);
  assert.notEqual(publishWindowVerdict('April 11th, 2019', window), null);
});

test('toUtcDayMs: ISO, ISO timestamp and ordinal land on the same UTC midnight; junk is NaN', () => {
  const { toUtcDayMs } = require('./date-utils.js');
  const want = Date.parse('2024-04-11T00:00:00Z');
  for (const v of ['2024-04-11', '2024-04-11T23:30:00Z', 'April 11th, 2024', '11th April 2024']) assert.equal(toUtcDayMs(v), want, v);
  for (const v of [null, undefined, '', 'garbage', 'For a previous production']) assert.ok(Number.isNaN(toUtcDayMs(v)), String(v));
  assert.equal(toUtcDayMs('2026-10'), Date.parse('2026-10-01T00:00:00Z'), 'month-only stays the 1st (UTC)');
});

test('normalizeDate: ISO partials keep their own day in every time zone (UTC read, like CI)', () => {
  const { normalizeDate } = require('./date-utils.js');
  assert.equal(normalizeDate('2026-10'), '2026-10-01');
  assert.equal(normalizeDate('2026'), '2026-01-01');
  assert.equal(normalizeDate('Oct 2026'), '2026-10-01');
});
