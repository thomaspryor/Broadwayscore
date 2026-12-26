// BRO-9963: a hand-set closing date moves EARLIER when two publishers announce an early close and the models agree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decidePinnedExtension, settlePinnedExtensions } = require('../../scripts/lib/pinned-closing-extension.js');
const { shortenPinnedClosingDate } = require('../../scripts/lib/closing-date-guard.js');

const TODAY = '2026-12-18';
const page = (url, published, headline, body) => ({
  url,
  html: `<html><head><title>${headline}</title><meta property="article:published_time" content="${published}T12:00:00Z"></head><body><p>${body}</p></body></html>`,
});
const downstate = () => ({
  id: 'downstate-2026', title: 'Downstate', category: 'broadway', status: 'open', venue: 'Booth Theatre', openingDate: '2026-11-15',
  closingDate: '2027-02-14', closingDateUpdatedAt: '2026-11-17', humanCorrectedClosingDate: true,
  closingExtensions: [{ announcedAt: '2026-11-17', from: '2027-01-10', to: '2027-02-14' }],
});
const BODY = 'Previously extended through February 14, 2027, it will play its final performance at the Booth Theatre January 10.';
const A = page('https://playbill.com/b', '2026-12-16', 'Downstate to Close Early on Broadway', BODY);
const B = page('https://deadline.com/b', '2026-12-17', "'Downstate' Sets Early Broadway Closing", BODY);
const decide = (pages, show = downstate(), opts = {}) => decidePinnedExtension(show, pages, { todayStr: TODAY, ...opts });

test('Downstate: two publishers announce January 10 against a stored February 14', () => {
  const d = decide([A, B]);
  assert.deepEqual([d.apply, d.kind, d.date, d.announcedAt], [true, 'early-close', '2027-01-10', '2026-12-16']);
});

test('one publisher, another theatre, a story older than the stored date, or a performer leaving do not move it', () => {
  assert.equal(decide([A]).reason, 'early-close-not-two-publishers-on-one-date');
  const move = (p, fn) => ({ ...p, html: fn(p.html) });
  assert.equal(decide([A, B].map(p => move(p, h => h.replace('Booth Theatre', 'Goodman Theatre')))).apply, false);
  assert.equal(decide([A, B].map(p => move(p, h => h.replace(/2026-12-1\dT/, '2026-11-16T')))).apply, false);
  const star = h => page(`https://${h}/s`, '2026-12-16', 'Jane Smith to End Run in Downstate', 'She plays her final performance at the Booth Theatre January 10.');
  assert.equal(decide([star('playbill.com'), star('deadline.com')]).apply, false);
});

test('a newer extension, or a newer closing story with another date, stops it; a dateless one does not', () => {
  const ext = page('https://variety.com/c', '2026-12-18', 'Downstate Extends Broadway Run After All', 'Now at the Booth Theatre through January 24, 2027.');
  assert.equal(decide([A, B, ext]).apply, false);
  const other = page('https://variety.com/d', '2026-12-18', 'Downstate Will Now Close Sooner', 'The final performance is January 3.');
  assert.equal(decide([A, B, other]).apply, false);
  const why = page('https://variety.com/e', '2026-12-18', 'Why Downstate Is Closing', 'Producers cite weak holiday sales.');
  assert.equal(decide([A, B, why]).date, '2027-01-10');
});

test('the date moves earlier, stays pinned, records no extension, and needs every model to agree', async () => {
  const says = d => ['a', 'b'].map(model => ({ model, ask: async () => JSON.stringify({ finalPerformance: d }) }));
  const html = { [A.url]: A.html, [B.url]: B.html };
  const rows = [{ url: A.url, title: 'Downstate to Close Early on Broadway' }, { url: B.url, title: 'Downstate Sets Early Broadway Closing' }];
  const run = async (show, extra = {}, more = []) => settlePinnedExtensions([show], {
    todayStr: TODAY, log: () => {},
    deps: { serpQuery: async () => [...rows, ...more], fetchPage: async url => ({ content: html[url] }), voters: says('2027-01-10'), ...extra },
  });
  const show = downstate();
  const r = await run(show);
  assert.equal(r.moved[0].kind, 'early-close');
  assert.equal(show.closingDate, '2027-01-10');
  assert.equal(show.humanCorrectedClosingDate, true);
  assert.equal(show.closingExtensions.length, 1);
  assert.match(show.closingDateSource, /closing date, early close announced 2026-12-16/);
  for (const voters of [says(null), says('2027-02-14'), says('2027-01-10').slice(1)]) {
    const s = downstate();
    await run(s, { voters });
    assert.equal(s.closingDate, '2027-02-14');
  }
  // An unread extension story could undo it; one more unread closing story could not.
  const s1 = downstate();
  assert.match((await run(s1, {}, [{ url: 'https://variety.com/x', title: 'Downstate Extends Broadway Run' }])).failed[0].reason, /could not read/);
  assert.equal(s1.closingDate, '2027-02-14');
  const s2 = downstate();
  await run(s2, {}, [{ url: 'https://variety.com/y', title: 'Downstate Posts Closing Notice' }]);
  assert.equal(s2.closingDate, '2027-01-10');
});

test('the guard only moves earlier, never before opening', () => {
  const s = downstate();
  assert.equal(shortenPinnedClosingDate(s, '2027-03-01', 'x', { todayStr: TODAY }), false);
  assert.equal(shortenPinnedClosingDate(s, '2026-11-01', 'x', { todayStr: TODAY }), false);
  assert.equal(s.closingDate, '2027-02-14');
});
