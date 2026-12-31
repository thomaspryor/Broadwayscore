// The one-off Best of lists email (BRO-10337): real data in, and it can only ever make a draft.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildBestOfListsEmail, parseOverallTopFive } from './best-of-lists-email.mjs';

const show = (i) => ({ id: `s${i}-2026`, slug: `s${i}`, title: `Show ${i}`, category: i === 2 ? 'off-broadway' : 'broadway', images: {} });
const shows = Array.from({ length: 12 }, (_, i) => show(i + 1));
const entry = (i) => ({ title: `Show ${i}`, showId: `s${i}-2026` });
const lists = [
  { id: 'a', outlet: 'A', critic: 'Ann', url: 'https://a.test', ranked: true, entries: shows.slice(0, 10).map((_, i) => entry(i + 1)) },
  { id: 'b', outlet: 'B', critic: 'Bo', url: 'https://b.test', ranked: true, entries: [entry(1), entry(11)] },
];
const row = (n) => `<a class="card p-3" href="/show/s${n}"><div class="w-6 tabular-nums">${n}</div><span>Critics 8${n}<!-- --> · Audience 9${n}</span><span class="x">Overall</span><span class="y" style="color:#FFD700">8${n}</span></a>`;
const page = `<h2>Critics' Top 5 of 2026</h2><h2>Overall Top 5 of 2026</h2>${[1, 2, 3, 4, 5].map(row).join('')}`;

test('reads our five Overall rows off the page, and refuses a page it cannot read fully', () => {
  assert.deepEqual(parseOverallTopFive(page)[1], { slug: 's2', rank: 2, overall: 82 });
  assert.throws(() => parseOverallTopFive(page.replace('>83</span>', '></span>')), /five complete rows/);
  assert.throws(() => parseOverallTopFive('<p>moved</p>'), /not found/);
});

test('numbers come from the tally; links are tagged; unsubscribe token stays intact', () => {
  const { subject, html, preheader } = buildBestOfListsEmail({ lists, shows, ours: parseOverallTopFive(page) });
  assert.equal(subject, '2 "Best Theater of 2026" lists, added up');
  assert.match(preheader, /^Show 1 came out on top\. 10 of the 11 shows/);
  // Points and the list count both sit on the right, as on the page readers click through to.
  assert.match(html, />#1 on 2 lists</);
  assert.match(html, />20<span[^>]*> pts<\/span><\/div><div[^>]*>2 lists</);
  assert.match(html, /collections\/best-of-2026\?utm_source=newsletter/);
  assert.match(html, /\{\{\{RESEND_UNSUBSCRIBE_URL\}\}\}/);
  assert.doesNotMatch(html, /undefined|NaN|—/);
  // Shows 2 and 11 tie on 9 points and share place 2, as on the page; nobody is third.
  const places = [...html.slice(0, html.indexOf('our own Top 5')).matchAll(/>(\d+)<\/td>/g)].map((m) => Number(m[1]));
  assert.deepEqual(places.slice(0, 4), [1, 2, 2, 4]);
  // Show 1 wins and has the most #1s, so there is no "but it's only on" line about it.
  assert.doesNotMatch(html, /got the most #1s/);
});

test('a pick without a show page is named in the error', () => {
  const bad = lists.map((l) => ({ ...l, entries: l.entries.map((e, i) => (i ? e : { title: 'Mystery Play', showId: null })) }));
  assert.throws(() => buildBestOfListsEmail({ lists: bad, shows, ours: parseOverallTopFive(page) }), /Mystery Play.*no show page/);
});

test('the script has no send path', () => {
  const src = fs.readFileSync(new URL('./best-of-lists-email.mjs', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(src, /\/send\b/);
});
