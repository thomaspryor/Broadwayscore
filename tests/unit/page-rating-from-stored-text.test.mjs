import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([{ id: 'x-off-west-end-2026', title: 'X' }]));
const P = require('../../scripts/lib/page-rating-policy.js');
const prose = 'The evening moves slowly and the two leads do what they can with a thin script about a mother and her daughter. '.repeat(12);

// BRO-10412: the page refuses a direct request, but the text we hold prints the rating.
const { storedTextView } = require('../../scripts/lib/page-rating-view.js');
const LIVES = `Culture The Lives of Others **** at The Adelphi Theatre Little London Whispers Nov 06, 2026. It started life as a movie. ${'Now the playwright has adapted it for the stage. '.repeat(6)}`;

test('a stored text that prints a rating gives the models a view; prose without one gives none', () => {
  assert.match(storedTextView(LIVES).view, /\*\*\*\* \(4 asterisks\)\s+at The Adelphi/);
  assert.equal(storedTextView(prose), null);
  assert.equal(storedTextView('**** too short'), null);
  for (const t of ['The Show **** at The Adelphi', '★★★★☆ The Show', 'SHOW * 1/2 out of ****', `${prose} Rating: * * *`]) assert.ok(storedTextView(`${t} ${prose}`), t);
  for (const t of ['a **bold** word', 'terms* apply', 'Say f*** it']) assert.equal(storedTextView(`${t} ${prose}`), null, t);
  const long = `${prose}${prose}${prose}${prose}${prose} Rating: 3/5`;
  assert.match(storedTextView(long).view, /middle of the review[\s\S]*Rating: 3\/5/);
});

test('a page that turned us away is asked again through its text, once', () => {
  const d = { url: 'https://a.test/x', textMark: 'aa', pageRatingCheck: { url: 'https://a.test/x', at: new Date().toISOString(), v: 1, result: 'nopage' } };
  const silent = { read: 9, printed: 0, lastRead: Date.now() };
  assert.equal(P.wantsRead(d, silent), true);
  assert.equal(P.wantsRead({ ...d, pageRatingCheck: { ...d.pageRatingCheck, text: 'aa' } }, silent), false);
  assert.equal(P.wantsRead({ ...d, pageRatingCheck: { ...d.pageRatingCheck, text: 'bb' } }, silent), true, 'a corrected text is asked again');
  assert.equal(P.wantsRead({ ...d, textMark: undefined }, silent), false);
  assert.equal(P.wantsRead({ url: d.url, textMark: 'aa' }, silent), true, 'a rating we already hold beats the sampling');
  assert.equal(P.textDue({ ...d, pageRatingCheck: { ...d.pageRatingCheck, result: 'none' } }), false, 'a page that was read has answered');
  const failed = (daysAgo) => ({ ...d, pageRatingCheck: { ...d.pageRatingCheck, result: 'failed', at: new Date(Date.now() - daysAgo * 864e5).toISOString() } });
  assert.equal(P.wantsRead(failed(0), silent), false, 'not again the same day');
  assert.equal(P.wantsRead(failed(2), silent), true, 'the models did not answer, so it is asked again even at an outlet that prints nothing');
});

test('the text vote stores what the voters agree on, and remembers a text without a rating', async () => {
  const { voteOnText, textMark } = require('../../scripts/settle-page-ratings.js');
  const text = textMark(LIVES);
  const say = (r) => [1, 2].map((n) => ({ model: `m${n}`, ask: async () => JSON.stringify(r) }));
  const show = { id: 'x-off-west-end-2026', title: 'The Lives of Others' };
  const d = { outletId: 'littlelondonwhispers', criticName: 'Richard Barber', fullText: LIVES };
  assert.deepEqual(await voteOnText(d, show, say({ rating: 4, scale: null, evidence: '**** (4 asterisks)' })), { result: 'rating', rating: 4, evidence: '**** (4 asterisks)', text });
  assert.deepEqual(await voteOnText(d, show, say({ rating: null, scale: null, evidence: '' }), { closed: 'noview' }), { result: 'noview', text });
  const never = [1, 2].map((n) => ({ model: `m${n}`, ask: async () => assert.fail('the same text must not be paid for twice') }));
  assert.deepEqual(await voteOnText(d, show, never, { prev: { result: 'nopage', text } }), { result: 'nopage', text });
  assert.deepEqual(await voteOnText(d, show, never, { prev: { at: 'x', url: 'y', v: 1, result: 'unproven', hold: 'scale-unknown', rating: 4, text } }), { result: 'rating', rating: 4, text });
  assert.deepEqual(await voteOnText(d, { id: 'z-2026', title: 'Height of the Storm' }, never), { result: 'nopage', text }, 'a text about another show is not asked');
  assert.deepEqual(await voteOnText({ ...d, fullText: prose }, show, say({ rating: 4 })), { result: 'nopage' });
});

test('five copied star glyphs may be greyed on the page, so they wait until the outlet shows another count (The Upcoming)', () => {
  assert.equal(P.bareGlyphs('★ ★ ★ ★ ★', null), true);
  assert.equal(P.bareGlyphs('★★★★★ (5 filled)', null), true, 'our own count is not a printed number');
  assert.equal(P.bareGlyphs('(5 filled)', null), true, 'nor when the models quote only that count');
  assert.equal(P.bareGlyphs('Great Comet of 1812 ★ ★ ★ ★', null), true, 'a year in the title is no rating');
  assert.equal(P.bareGlyphs('★★★ 3 stars', null), false);
  assert.equal(P.bareGlyphs('★★★☆☆', 5), false);
  assert.equal(P.bareGlyphs('**** (4 asterisks)', null), false);
  const check = { result: 'rating', rating: 5, iconsOnly: true, text: 'aa' };
  const stat = P.outletStats([{ outletId: 'theupcoming', pageRatingCheck: check }]).theupcoming;
  assert.deepEqual(P.storable(check, stat, 5), { hold: 'icons-never-vary' });
  const pages = [3, 5].map((rating) => ({ outletId: 'theupcoming', pageRatingCheck: { result: 'rating', rating, iconsOnly: true } }));
  assert.deepEqual(P.storable(check, P.outletStats(pages).theupcoming, 5), { hold: 'icons-never-vary' }, 'icons that vary on pages do not vouch for copied text');
});

test('the page is opened again before the text answers for a "noview" that does not say why; a changed text is asked again', () => {
  const at = new Date().toISOString();
  const rec = (c, textMark = 'aa') => ({ url: 'u', textMark, pageRatingCheck: { url: 'u', at, v: 1, ...c } });
  assert.equal(P.askTextOnly(rec({ result: 'nopage' })), true);
  assert.equal(P.askTextOnly(rec({ result: 'noview' })), false, 'another critic may stand at the address');
  assert.equal(P.textDue(rec({ result: 'noview' })), true);
  assert.equal(P.askTextOnly(rec({ result: 'noview', text: 'bb' })), true);
  assert.equal(P.textDue(rec({ result: 'unproven', rating: 5, text: 'bb' })), true, 'held, and its text has changed since');
  assert.equal(P.textDue(rec({ result: 'unproven', rating: 5, fromText: 'nopage' })), true, 'read by the first version, which did not hold bare stars');
  assert.equal(P.textDue(rec({ result: 'unproven', rating: 5, text: 'aa' })), false);
  assert.equal(P.textDue(rec({ result: 'unproven', rating: 5 })), false, 'a reading of the page itself');
  assert.equal(P.waitingReads([{ d: rec({ result: 'unproven', rating: 5, text: 'bb' }) }]).length, 0, 'the stale reading is not judged');
  assert.equal(P.waitingReads([{ d: rec({ result: 'unproven', rating: 5, text: 'aa' }) }]).length, 1);
});

test('a one-word title has to stand in its own case, and a date is no rating', () => {
  assert.equal(P.textNamesShow('She came back after six years **** to the stage', 'Six'), false);
  assert.equal(P.textNamesShow('SIX **** at the Vaudeville', 'Six'), true);
  assert.equal(P.textNamesShow('In Six the queens sing', 'Six'), true);
  assert.equal(P.textNamesShow('A play called the lives of others ****', 'The Lives of Others'), true);
  assert.equal(P.textNamesShow('Oh yes, Hamilton! ****', 'Hamilton!'), true);
  assert.equal(storedTextView(`Opened 12/5/2026 and seen on 3/4/26. ${prose}`), null);
  assert.ok(storedTextView(`${prose} 4/5`));
});
