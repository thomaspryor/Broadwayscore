// BRO-8800: the press-night preflight pages only on credit problems that can
// break tonight; a burn forecast weeks out is a note.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { preflightVerdict, REQUIRED } = require('./press-night-preflight.js');

const ok = (name) => ({ name, status: 'pass', message: 'ok' });
const base = (sdRow) => REQUIRED.map((n) => (n === 'ScrapingDog' ? sdRow : ok(n)));

test('2026-12-05 email: forecast 18 days out is a note, not a page', () => {
  const v = preflightVerdict({ results: base({ name: 'ScrapingDog', status: 'fail', message: '4906k credits left (95%) · 275k/day burn · renews in 29d · exhausts in ~18d (BEFORE renewal)' }) });
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  assert.equal(v.notes.length, 1);
});

test('forecast under 2 days still pages', () => {
  const v = preflightVerdict({ results: base({ name: 'ScrapingDog', status: 'fail', message: '40k credits left (1%) · 200k/day burn · renews in 20d · exhausts in ~1d (BEFORE renewal)' }) });
  assert.equal(v.ok, false);
});

test('exhausted still pages', () => {
  const v = preflightVerdict({ results: base({ name: 'ScrapingDog', status: 'fail', message: '0k credits left (0%) · 100k/day burn · renews in 10d · EXHAUSTED' }) });
  assert.equal(v.ok, false);
});

test('a dead key (non-forecast fail) still pages', () => {
  const v = preflightVerdict({ results: base({ name: 'ScrapingDog', status: 'fail', message: 'HTTP 401 invalid api key' }) });
  assert.equal(v.ok, false);
});

test('unset key still pages', () => {
  const v = preflightVerdict({ results: base({ name: 'ScrapingDog', status: 'skip', message: 'Key not set' }) });
  assert.equal(v.ok, false);
});
