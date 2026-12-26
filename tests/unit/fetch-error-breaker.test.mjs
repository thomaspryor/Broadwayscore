// BRO-9989: dead links on one site must not end the critic-name run; a real scraper outage must.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { createFetchErrorBreaker } = require('../../scripts/lib/fetch-error-breaker');

test('the 22:24 UTC Dec 26 run: nine dead links on one paper plus one elsewhere do not stop it', () => {
  const b = createFetchErrorBreaker();
  for (let i = 1; i <= 9; i++) b.error(`https://www.nydailynews.com/2026/11/${i}`);
  b.error('https://www.westendextra.co.uk/article/review-eurotrash-at-young-vic');
  assert.equal(b.scraperDown(), false);
});

test('ten failures in a row across several sites stop it', () => {
  const b = createFetchErrorBreaker();
  for (let i = 0; i < 9; i++) b.error(`https://site${i % 5}.com/${i}`);
  assert.equal(b.scraperDown(), false);
  b.error('https://site5.com/x');
  assert.equal(b.scraperDown(), true);
});

test('a page that loads resets the run of failures', () => {
  const b = createFetchErrorBreaker();
  for (let i = 0; i < 9; i++) b.error(`https://site${i}.com/`);
  b.success('https://ok.com/');
  b.error('https://site9.com/');
  assert.equal(b.scraperDown(), false);
});

test('a site is skipped after three failures in a row, others are not', () => {
  const b = createFetchErrorBreaker();
  b.error('https://www.a.com/1'); b.error('https://a.com/2');
  assert.equal(b.skipHost('https://a.com/3'), false);
  b.error('https://a.com/3');
  assert.equal(b.skipHost('https://www.a.com/4'), true);
  assert.equal(b.skipHost('https://b.com/1'), false);
  b.success('https://a.com/5');
  assert.equal(b.skipHost('https://a.com/6'), false);
});
