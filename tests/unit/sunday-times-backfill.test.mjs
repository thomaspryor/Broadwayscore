import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lib = require('../../scripts/lib/sunday-times-backfill.js');

const show = (over) => ({ id: 'x-2018', title: 'Uncle Vanya', venue: 'Hampstead Theatre', openingDate: '2018-12-05', category: 'west-end', ...over });
const body = (w) => `${w} `.repeat(30).trim();

test('a show holding the daily review is still missing the Sunday one', () => {
  const reviews = ['times-uk', ...Array.from({ length: 10 }, (_, i) => `o${i}`)].map((outletId) => ({ showId: 'x-2018', outletId }));
  assert.equal(lib.missingShows([show()], reviews).length, 1);
  assert.deepEqual(lib.coverageByYear([show()], reviews), { 2018: { shows: 1, held: 0 } });
  assert.equal(lib.missingShows([show()], [...reviews, { showId: 'x-2018', outletId: 'sunday-times' }]).length, 0);
});

test('one rating on a page of two shows is never given to the wrong one', () => {
  const headline = 'Theatre reviews: Uncle Vanya; The Wild Duck';
  const vanya = 'Uncle Vanya at the Hampstead is a fine, sad evening out. DM';
  const duck = show({ title: 'The Wild Duck', venue: 'Almeida Theatre' });
  const text = (lines) => ({ headline, text: lines.join('\n') });
  const after = lib.sectionFor(duck, text([vanya, 'The Wild Duck Almeida Theatre, London ★★☆☆☆', `The Wild Duck ${body('limps along')}. DM`]), 'headline');
  assert.match(after.text, /limps along/);
  assert.doesNotMatch(after.text, /fine, sad/);
  assert.equal(lib.sectionFor(duck, text([vanya, `The Wild Duck ${body('limps along')}. DM`, 'The Wild Duck Almeida Theatre, London ★★☆☆☆']), 'headline'), null);
});

test('a review keeps its own last paragraph when that ends on the address', () => {
  const mine = `${body('Chekhov')} Hampstead Theatre, London NW3, until Feb 26`;
  const other = `${body('Ducks')} Almeida, London N1`;
  const vanya = `Uncle Vanya is fine. ${body('Samovar')}`;
  const cut = (text) => lib.sectionFor(show(), { headline: 'Uncle Vanya review', text }, 'headline').text;
  assert.match(cut(`${vanya}\n${mine}`), /until Feb 26$/);
  assert.match(cut(`${vanya}\n${other}\nA later thought.`), /later thought\.$/, 'nothing after an address is lost');
  assert.doesNotMatch(cut(`${vanya}\n${other}`), /Ducks/);
});

test("a daily critic's review with a written-out date is still the daily's", () => {
  const link = { headline: 'Uncle Vanya at the Hampstead', url: 'https://www.thetimes.com/x-abc' };
  const r = (publishDate) => ({ url: link.url, criticName: 'Dominic Maxwell', publishDate });
  assert.deepEqual(['November 5, 2019', '2019-11-05', 'November 5, 2023'].map((d) => lib.isMisfiledSunday(r(d), link)), [false, false, true]);
});

test('a headline without "The Musical" still names the show', () => {
  const url = 'https://www.thetimes.com/culture/theatre-dance/article/six-abc';
  assert.equal(lib.isCandidateLink({ url, headline: 'Six at the Arts: divorced, beheaded, sold out' }, ['Six The Musical']), true);
});

test('the author is read from page data of every shape, and a broken block is skipped', () => {
  const author = { '@type': 'Person', name: 'Christopher Hart' };
  for (const data of [{ author }, [{ author: [author] }], { '@graph': [{ '@type': 'WebPage' }, { author }] }]) {
    assert.equal(lib.pageAuthors(['{broken', JSON.stringify(data)]), 'Christopher Hart');
  }
  assert.equal(lib.pageAuthors(['{}']), '');
});

test('only the Sundays around the opening are read', () => {
  assert.deepEqual(lib.sundaysFor('2018-12-05'), ['2018-12-02', '2018-12-09', '2018-12-16', '2018-12-23', '2018-12-30', '2019-01-06']);
});

test('the daily article already held is never filed as the Sunday review', () => {
  const a = { url: 'https://www.thetimes.com/culture/article/uncle-vanya-review-abc123', date: '2018-12-09', headline: 'Theatre review: Uncle Vanya', byline: 'Quentin Letts', text: 'Uncle Vanya at the Hampstead is fine.' };
  assert.equal(lib.pickArticle(show(), [a], ['https://www.thetimes.co.uk/article/uncle-vanya-review-abc123']), null);
  assert.equal(lib.pickArticle(show(), [a], []).url, a.url);
});

test('listings and features are not reviews', () => {
  assert.equal(lib.isReviewArticle({ headline: 'What’s on at the theatre: Uncle Vanya', byline: 'Quentin Letts' }), false);
  assert.equal(lib.isReviewArticle({ headline: 'How to make a hit musical', byline: 'Liam Kelly' }), false);
  assert.equal(lib.isReviewArticle({ headline: 'Theatre review: Rust', byline: '' }), true);
});

test('a round-up is cut to this show, and stops at its initials', () => {
  const text = [
    'Uncle Vanya Hampstead Theatre, London NW3 ★★★', `${body('Chekhov')}. JE`,
    `Lamplighters, which has no heading. ${body('Charades')}`,
    'Sleeping Beauty Theatre Royal Stratford East, London E15 ★★★★', `${body('Panto')}. MS`,
  ].join('\n');
  const sec = lib.sectionFor(show(), { headline: 'Theatre reviews', text }, 'headline');
  assert.equal(sec.stars, '3/5');
  assert.match(sec.text, /Chekhov/);
  assert.doesNotMatch(sec.text, /Charades|Panto/);
});

test('headings stacked before or after the reviews still give each show its own part', () => {
  const rows = ['Macbeth Royal Shakespeare Theatre ★★★★☆', 'As You Like It Shakespeare’s Globe ★★★☆☆'];
  const prose = [`Macbeth is loud. ${body('Dagger')}`, `The Globe’s As You Like It is slight. ${body('Forest')}`];
  const s = show({ title: 'As You Like It', venue: "Shakespeare's Globe" });
  for (const lines of [[...rows, ...prose], [...prose, ...rows]]) {
    const sec = lib.sectionFor(s, { headline: 'Macbeth review', text: lines.join('\n') }, 'body');
    assert.equal(sec.stars, '3/5');
    assert.match(sec.text, /Forest/);
    assert.doesNotMatch(sec.text, /Dagger/);
  }
});

test('a show is recorded as having none only when every Sunday and article was read', () => {
  const all = new Set(lib.sundaysFor('2018-12-05'));
  assert.equal(lib.outcomeFor(show(), null, all, []), 'none');
  assert.equal(lib.outcomeFor(show(), null, new Set(['2018-12-09']), []), 'incomplete');
  assert.equal(lib.outcomeFor(show(), null, all, [{ date: '2018-12-09' }]), 'incomplete');
  assert.equal(lib.outcomeFor(show(), { section: null }, all, []), 'needs-split');
});

test('titles match as pages print them', () => {
  assert.ok(lib.titleMentions('9 to 5 is broad fun', '9 to 5 The Musical'));
  assert.ok(lib.titleMentions('Girls and Boys', 'Girls & Boys'));
  assert.equal(lib.titleMentions('a red curtain', 'Red'), 0);
});

test('a Sunday review filed as the daily is moved; a weekday critic’s online copy is not', () => {
  const link = { headline: 'Theatre review: Three Sisters; Sweat' };
  assert.equal(lib.isMisfiledSunday({ url: 'u', criticName: 'Jane Edwardes' }, link), true);
  assert.equal(lib.isMisfiledSunday({ url: 'u', criticName: 'Clive Davis' }, link), false);
  assert.equal(lib.isMisfiledSunday({ url: 'u', criticName: 'Julia Llewellyn-Smith' }, { headline: 'A remarkable true story' }), false);
  assert.equal(lib.isMisfiledSunday({ url: 'u', criticName: 'Jane Edwardes' }, undefined), false);
});

test('an item on the row’s own line, directly above the next row, keeps its review', () => {
  const text = [`Uncle Vanya Hampstead Theatre ★★★★ ${body('Chekhov')}`, 'Noises Off Lyric ★★★★', body('Frayn')].join('\n');
  const sec = lib.sectionFor(show(), { headline: 'Theatre reviews', text }, 'headline');
  assert.match(sec.text, /Chekhov/);
  assert.doesNotMatch(sec.text, /Frayn/);
});

test('a short title hidden behind "The Musical" still needs the venue', () => {
  const s = show({ title: 'Six The Musical', venue: 'Arts Theatre' });
  const a = { headline: 'Theatre review: Pinter Five, Pinter Six', byline: 'Christopher Hart', text: 'Pinter Six at the Harold Pinter is sharp.' };
  assert.equal(lib.matchArticle(s, a), null);
});

test('one closing star row does not give its show the whole column', () => {
  const text = [`It starts with a bang. ${body('Pygmalion')}`, `Anthropology at Hampstead is clever. ${body('Machines')} Anthropology wins.`, 'Anthropology Hampstead Theatre ★★★'].join('\n');
  const sec = lib.sectionFor(show({ title: 'Anthropology' }), { headline: 'Pygmalion review', text }, 'body');
  assert.doesNotMatch(sec.text, /Pygmalion/);
});

test('closing capsules and later signed items are not part of a review', () => {
  const capsules = `Uncle Vanya is fine. ${body('Chekhov')}\n${body('Bennett comedy')} Menier Chocolate Factory, London SE1, until Feb 26`;
  assert.doesNotMatch(lib.sectionFor(show(), { headline: 'Uncle Vanya', text: capsules }, 'headline').text, /Bennett/);
});

test('a daily critic’s Sunday-indexed review is neither filed nor moved', () => {
  const a = { url: 'https://www.thetimes.com/article/x-zz9', date: '2018-12-09', headline: 'Uncle Vanya review', byline: 'Clive Davis', text: 'Uncle Vanya at the Hampstead.' };
  assert.equal(lib.pickArticle(show(), [a], []), null);
  assert.equal(lib.isMisfiledSunday({ url: 'u', criticName: 'Unknown', publishDate: '2018-12-09' }, { headline: 'Uncle Vanya review' }), false);
});
