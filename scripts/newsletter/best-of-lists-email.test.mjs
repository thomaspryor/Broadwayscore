// The one-off Best of lists email (BRO-10337): real data in, and it can only ever make a draft.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildBestOfListsEmail, draftDrift, parseOurTopFives } from './best-of-lists-email.mjs';

const show = (i) => ({ id: `s${i}-2026`, slug: `s${i}`, title: `Show ${i}`, category: i === 2 ? 'off-broadway' : 'broadway', images: {} });
const shows = Array.from({ length: 12 }, (_, i) => show(i + 1));
const entry = (i) => ({ title: `Show ${i}`, showId: `s${i}-2026` });
const lists = [
  { id: 'a', outlet: 'A', critic: 'Ann', url: 'https://a.test', ranked: true, entries: shows.slice(0, 10).map((_, i) => entry(i + 1)) },
  { id: 'b', outlet: 'B', critic: 'Bo', url: 'https://b.test', ranked: true, entries: [entry(1), entry(11)] },
];
const card = (n, mid, right) => `<a class="card p-3" href="/show/s${n}"><div class="w-6 tabular-nums">${n}</div><span>PLAY</span><span>${n === 1 ? 'REVIVAL' : 'ORIGINAL'}</span>${mid}${right}</a>`;
const five = (fn) => [1, 2, 3, 4, 5].map(fn).join('');
const page = `<h2>Critics&#x27; Top 5 of 2026</h2>${five((n) => card(n, '', `<span class="x">Critics</span><div class="y">7${n}</div>`))}`
  + `<h2>Audiences&#x27; Top 5 of 2026</h2>${five((n) => card(n, '', `<span class="x">Audience</span><div class="y" aria-label="Audience grade A+">A+</div><span class="z">9${n}.4</span>`))}`
  + `<h2>Overall Top 5 of 2026</h2>${five((n) => card(n, `<span>Critics\u00a07${n}<!-- --> · Audience\u00a09${n}</span>`, `<span class="x">Overall</span><span class="y" style="color:#FFD700">8${n}</span>`))}`;

test('reads our three Top 5s off the page, and refuses a page it cannot read fully', () => {
  const ours = parseOurTopFives(page);
  assert.deepEqual(Object.keys(ours), ['critics', 'audience', 'overall']);
  assert.deepEqual(ours.critics[0], { slug: 's1', rank: 1, revival: true, score: 71 });
  assert.deepEqual(ours.audience[1], { slug: 's2', rank: 2, revival: false, score: 92.4, grade: 'A+' });
  assert.deepEqual(ours.overall[2], { slug: 's3', rank: 3, revival: false, score: 83, critics: 73, audience: 93 });
  assert.throws(() => parseOurTopFives(page.replace('>83</span>', '></span>')), /Overall.*five complete rows/);
  assert.throws(() => parseOurTopFives(page.replace('>73</div>', '></div>')), /Critics.*five complete rows/);
  assert.throws(() => parseOurTopFives('<p>moved</p>'), /not found/);
});

test('our lists come critics, audiences, overall; both buttons are centered; no personal sign-off', () => {
  const { html } = buildBestOfListsEmail({ lists, shows, ours: parseOurTopFives(page) });
  const at = ["Critics' Top 5", "Audiences' Top 5", 'Overall Top 5'].map((h) => html.indexOf(h));
  assert.ok(at[0] > 0 && at[1] > at[0] && at[2] > at[1], String(at));
  const buttons = [...html.matchAll(/text-align:center;">(?=<a [^>]*>See the full list<)/g)];
  assert.equal(buttons.length, 2);
  assert.ok(buttons[1].index > at[2]);
  assert.doesNotMatch(html, /Hit reply|Happy New Year/);
});

test('numbers come from the tally; links are tagged; unsubscribe token stays intact', () => {
  const { subject, html, preheader } = buildBestOfListsEmail({ lists, shows, ours: parseOurTopFives(page) });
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

test('the list fades out after ten and ends on one button to the full list', () => {
  const more = Array.from({ length: 16 }, (_, i) => show(i + 1));
  const long = [{ ...lists[0], entries: more.map((_, i) => entry(i + 1)) }];
  const { html } = buildBestOfListsEmail({ lists: long, shows: more, ours: parseOurTopFives(page) });
  const list = html.slice(0, html.indexOf('our own Top 5'));
  const at = (i) => list.indexOf(`>Show ${i}</a>`);
  assert.ok(at(10) > 0 && at(13) > at(12) && at(12) > at(11));
  assert.equal(at(14), -1);
  // Full-strength white stops at #10, and the faded rows open the list, not a show page.
  assert.match(list.slice(at(10) - 200, at(10)), /color:#ffffff/);
  const faded = list.slice(list.lastIndexOf('<table', at(11)), list.indexOf('See the full list'));
  assert.doesNotMatch(faded, /color:#ffffff|href="[^"]*\/show\//);
  assert.equal(list.split('See the full list').length, 2);
});

test('a pick without a show page is named in the error', () => {
  const bad = lists.map((l) => ({ ...l, entries: l.entries.map((e, i) => (i ? e : { title: 'Mystery Play', showId: null })) }));
  assert.throws(() => buildBestOfListsEmail({ lists: bad, shows, ours: parseOurTopFives(page) }), /Mystery Play.*no show page/);
});

test('a draft the owner changed since --pull is never replaced', () => {
  const saved = { html: '<p>a</p>', subject: 's', from: 'f', reply_to: ['r'], audience_id: '1', topic_id: '2' };
  assert.deepEqual(draftDrift(saved, { ...saved, reply_to: ['r'], text: 'x' }), []);
  assert.deepEqual(draftDrift(saved, { ...saved, html: '<p>his words</p>' }), ['html']);
  assert.deepEqual(draftDrift(saved, { ...saved, from: 'Tom' }), ['from']);
  assert.ok(draftDrift(null, saved).length);
});

test('the script has no send path', () => {
  const src = fs.readFileSync(new URL('./best-of-lists-email.mjs', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(src, /\/send\b/);
});
