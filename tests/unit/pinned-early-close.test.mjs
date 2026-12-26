// BRO-9963: a hand-set closing date moves EARLIER when two publishers announce an early close and the models agree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decidePinnedExtension, settlePinnedExtensions } = require('../../scripts/lib/pinned-closing-extension.js');
const { shortenPinnedClosingDate, extendPinnedClosingDate, writeClosingDate, canWriteClosingDate } = require('../../scripts/lib/closing-date-guard.js');

const { closingExtensionsValueProblem } = require('../../scripts/lib/feedback-pipeline-fields.js');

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
  const off = page('https://variety.com/f', '2026-12-18', 'Downstate Closing Called Off', 'It plays at the Booth Theatre through February 14, 2027 as planned.');
  assert.equal(decide([A, B, off]).apply, false, 'a correction that restates our date');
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
  // Five closing notices must not crowd out the extension that undoes them.
  const s3 = downstate();
  const pile = ['1', '2', '3', '4', '5'].map(n => ({ url: `https://variety.com/${n}`, title: 'Downstate Posts Closing Notice' }));
  assert.match((await run(s3, {}, [...pile, { url: 'https://variety.com/x', title: 'Downstate Extends Broadway Run' }])).failed[0].reason, /could not read/);
  // The first two searches miss the later extension; the one made before writing finds it.
  const s6 = downstate();
  const saved = page('https://variety.com/z', '2026-12-18', 'Downstate Extends Broadway Run After All', 'Now at the Booth Theatre through January 24, 2027.');
  await run(s6, {
    serpQuery: async (q, o) => (/reprieve/.test(q) ? (assert.equal(o.dateRange.dateMin.toISOString().slice(0, 10), '2026-12-17'), [{ url: saved.url, title: 'Downstate Extends Broadway Run After All' }]) : rows),
    fetchPage: async url => ({ content: url === saved.url ? saved.html : html[url] }),
  });
  assert.equal(s6.closingDate, '2027-02-14');
  assert.equal(show.closingDateUpdatedAt, '2026-12-17', 'stamped with the newest story read, so a missed later one is still seen tomorrow');
  // Refused by the guard: reported, not counted as moved.
  const s4 = { ...downstate(), openingDate: '2027-01-20' };
  const r4 = await run(s4);
  assert.deepEqual([r4.moved.length, r4.failed.length, s4.closingDate], [0, 1, '2027-02-14']);
  // Both stories carry a stray earlier date: the models pick the real one.
  const s5 = downstate();
  const stray = p => p.html.replace('</p>', ' The digital lottery runs through December 27.</p>');
  await run(s5, { fetchPage: async url => ({ content: stray(url === A.url ? A : B) }) });
  assert.equal(s5.closingDate, '2027-01-10');
});

test('the guard only moves earlier, never before opening', () => {
  const s = downstate();
  assert.equal(shortenPinnedClosingDate(s, '2027-03-01', 'x', { todayStr: TODAY }), false);
  assert.equal(shortenPinnedClosingDate(s, '2026-11-01', 'x', { todayStr: TODAY }), false);
  assert.equal(s.closingDate, '2027-02-14');
});

test('ticket sites cannot put the cancelled weeks back, and a later reprieve is valid data', () => {
  const s = { ...downstate(), humanCorrectedClosingDate: undefined };
  shortenPinnedClosingDate(s, '2027-01-10', '2026-12-16 (x)', { todayStr: TODAY });
  assert.equal(canWriteClosingDate(s, '2027-02-14'), false);
  assert.equal(writeClosingDate(s, '2027-02-14', 'TodayTix', { log: () => {} }), false);
  assert.equal(s.closingDate, '2027-01-10');
  const status = fs.readFileSync(new URL('../../scripts/update-show-status.js', import.meta.url), 'utf8');
  assert.match(status, /canWriteClosingDate\(closedMatch, ttEndDate/, 'nor reopen the show after it closed');
  assert.match(status, /canWriteClosingDate\(match, ttEndDate\)/);
  assert.equal(extendPinnedClosingDate(s, '2027-01-24', 'new closing date, extension announced', { todayStr: TODAY }), true);
  assert.equal(closingExtensionsValueProblem(s.closingExtensions), null);
  assert.equal(canWriteClosingDate(s, '2027-02-14'), true, 'back to normal once extended');
  assert.match(closingExtensionsValueProblem([{ from: '2027-01-10', to: '2027-02-14' }, { from: '2027-02-14', to: '2027-02-14' }]), /later/);
});

test('"West End" before a date is not an ending', () => {
  const { laterRunEnds } = require('../../scripts/lib/pinned-closing-extension.js');
  assert.deepEqual(laterRunEnds('It opens in the West End on January 10. Closing night is February 6.', { after: TODAY, publishedAt: TODAY, london: true }), ['2027-02-06']);
});

test('notice, then a partial reprieve, both still earlier than our date: the reprieve is the answer', () => {
  const ext = h => page(`https://${h}/r`, '2026-12-18', 'Downstate Extends Broadway Run After All', 'It would have closed January 10. It now plays the Booth Theatre through January 24, 2027.');
  const d = decide([A, B, ext('variety.com'), ext('broadway.com')]);
  assert.deepEqual(d.options.map(o => o.date), ['2027-01-24']);
  // An older extension that leads to the date we hold says nothing about an early close.
  const same = h => page(`https://${h}/r`, '2026-12-18', 'Downstate Extends Broadway Run', 'It was to be closing January 10. It now plays the Booth Theatre through February 14, 2027.');
  assert.equal(decide([same('variety.com'), same('broadway.com')]).apply, false);
});
