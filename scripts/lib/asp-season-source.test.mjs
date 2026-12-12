import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { SEASON_SOURCES, seasonFetchOptions } = require('./city-finder-config');
const { pageToText } = require('./season-page-reader');
const { fromPageRows } = require('./city-season');

test('ASP uses its rendered season and the reader retains real production dates', () => {
  const url = SEASON_SOURCES["Actors' Shakespeare Project"].pages[0];
  assert.equal(url, 'https://actorsshakespeareproject.org/');
  assert.deepEqual(seasonFetchOptions(url), { preferPlaywright: true, renderJs: true });
  assert.deepEqual(seasonFetchOptions('https://example.com/'), {});
  const html = readFileSync(new URL('./fixtures/asp-season-rendered.html', import.meta.url), 'utf8');
  const { text } = pageToText(html, url);
  for (const s of ['The Complete Works of Jane Austen, Abridged December 4 - December 27, 2026', 'Hamlet January 28 - February 21, 2027', "August Wilson's Jitney April 9 – May 2, 2027"]) assert.ok(text.includes(s), s);
  const rows = [
    { title: 'The Complete Works of Jane Austen, Abridged', start: '2026-12-04', end: '2026-12-27', type: 'play' },
    { title: 'Hamlet', start: '2027-01-28', end: '2027-02-21', type: 'play' },
    { title: "August Wilson's Jitney", start: '2027-04-09', end: '2027-05-02', type: 'play' },
  ];
  assert.equal(fromPageRows(rows, { theatre: { name: "Actors' Shakespeare Project", city: 'Boston' }, pageText: text, pageUrl: url, today: '2026-12-03', horizonDays: 180 }).length, 3);
});
