import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { isValidTodayTixUrl } = createRequire(import.meta.url)('./todaytix-url-format.js');

test('accepts slugged, id-only and non-nyc/london city urls', () => {
  for (const u of [
    'https://www.todaytix.com/nyc/shows/48493-wild-rose',
    'https://www.todaytix.com/nyc/shows/1299',
    'https://www.todaytix.com/london/shows/46244',
    'https://www.todaytix.com/washington-dc/shows/46646-the-bodyguard',
    'https://www.todaytix.com/chicago/shows/46218-million-dollar-quartet?x=1',
  ]) assert.equal(isValidTodayTixUrl(u), true, u);
});

test('rejects search, empty and id-less urls', () => {
  for (const u of ['https://www.todaytix.com/nyc/shows?q=Wild+Rose', '', null, 'https://www.todaytix.com/nyc/shows/wild-rose', 'https://www.todaytix.com/nyc/shows/']) {
    assert.equal(isValidTodayTixUrl(u), false, String(u));
  }
});

test('rejects other hosts that merely contain the todaytix path', () => {
  assert.equal(isValidTodayTixUrl('https://evil.com/?u=todaytix.com/nyc/shows/1'), false);
  assert.equal(isValidTodayTixUrl('https://nottodaytix.com/nyc/shows/1'), false);
  assert.equal(isValidTodayTixUrl('https://www.todaytix.com/nyc/shows/123/'), true);
});
