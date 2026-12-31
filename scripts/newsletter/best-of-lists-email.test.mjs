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
  assert.deepEqual(parseOverallTopFive(page)[1], { slug: 's2', rank: 2, parts: [82, 92], overall: 82 });
  assert.throws(() => parseOverallTopFive(page.replace('Critics 83', '')), /five complete rows/);
  assert.throws(() => parseOverallTopFive('<p>moved</p>'), /not found/);
});

test('numbers come from the tally; links are tagged; unsubscribe token stays intact', () => {
  const { subject, html, preheader } = buildBestOfListsEmail({ lists, shows, ours: parseOverallTopFive(page) });
  assert.equal(subject, "2 critics' Best of 2026 lists, added up");
  assert.match(preheader, /^Show 1 came out on top\. 10 of the 11 shows/);
  assert.match(html, /Picked #1 by 2 critics/);
  assert.match(html, /collections\/best-of-2026\?utm_source=newsletter/);
  assert.match(html, /\{\{\{RESEND_UNSUBSCRIBE_URL\}\}\}/);
  assert.doesNotMatch(html, /undefined|NaN|—/);
});

test('the script has no send path', () => {
  const src = fs.readFileSync(new URL('./best-of-lists-email.mjs', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(src, /\/send\b/);
});
