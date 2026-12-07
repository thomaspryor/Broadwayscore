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
const RAW = /(new Date|Date\.parse)\([\w.]*publishDate\b/;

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
