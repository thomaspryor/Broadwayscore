// BRO-8326: a pull quote must come from the part of the article about THIS show.
// Synthetic text shaped like the two Come From Away reviews Dan reported on 2026-11-25
// (real review text is private): a Village Voice column covering two shows, and an Out
// Magazine news column whose Come From Away blurb comes 3,900 characters after its lede.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { quoteInOtherShowPassage, buildEvidenceIndex } = require('./pull-quote-other-show.js');
const guards = require('./pull-quote-guards.js');
const { useShowsFixture } = require('./shows-json-fixture.js');

const cfa = {
  id: 'come-from-away-2017', title: 'Come From Away', openingDate: '2017-03-12',
  cast: [{ name: 'Jenn Colella' }, { name: 'Chad Kimball' }],
  creativeTeam: [{ name: 'Irene Sankoff' }, { name: 'David Hein' }, { name: 'Christopher Ashley' }],
};
const price = {
  id: 'the-price-2017', title: 'The Price', openingDate: '2017-03-16',
  cast: [{ name: 'Mark Ruffalo' }, { name: 'Danny DeVito' }, { name: 'Tony Shalhoub' }],
  creativeTeam: [{ name: 'Terry Kinney' }],
};
// BRO-8107: lookups by id read this fixture, never the live data/shows.json.
process.on('exit', useShowsFixture([cfa, price]));
const index = buildEvidenceIndex([cfa, price, { id: 'sweat-2017', title: 'Sweat', openingDate: '2017-03-26', cast: [] }]);

const filler = (n) => ' The evening moves briskly and the staging keeps every scene in motion.'.repeat(n);
const QUOTE_PRICE = "Buloff's comedy was gigantic; DeVito's feisty, energetic extravagance makes him loom nearly as large.";
const vv = {
  showId: cfa.id, showTitle: cfa.title, publishDate: '2017-03-17',
  fullText: `'Come From Away' and 'The Price' Weigh the Pros and Cons.${filler(6)} Come From Away tells the story of Gander. `
    + `Ashley's cast moves like a single organism, and Jenn Colella is superb.${filler(6)}\n\n`
    + `The Price (American Airlines Theatre) is Arthur Miller's argument about family. The cop calls in a furniture dealer (Danny DeVito) whose bargaining soothes tensions. `
    + `The play has a long history, since John Stix's 1979 version, with Joseph Buloff as the furniture dealer. ${QUOTE_PRICE} As the play's old arguments mount, it grows dense.`,
};

test('Village Voice: the paragraph on The Price is rejected on Come From Away', () => {
  const r = quoteInOtherShowPassage(QUOTE_PRICE, vv, cfa, index);
  assert.equal(r && r.rule, 'other-show');
});

test('a later fragment alone cannot establish which show an ellipsis quote belongs to', () => {
  for (const first of ['Too short', 'The missing introductory words']) {
    assert.equal(quoteInOtherShowPassage(first + ' ... ' + QUOTE_PRICE, vv, cfa, index), null);
  }
  const folded = QUOTE_PRICE.replaceAll("'", '’').replace('feisty, ', 'feisty,\n');
  assert.equal(quoteInOtherShowPassage(folded, vv, cfa, index)?.rule, 'other-show');
});

test('Village Voice: a Come From Away sentence from the same column is kept', () => {
  assert.equal(quoteInOtherShowPassage("Ashley's cast moves like a single organism, and Jenn Colella is superb.", vv, cfa, index), null);
});

test('the same paragraph is fine on the show it is about', () => {
  const asPrice = { ...vv, showId: price.id, showTitle: price.title };
  assert.equal(quoteInOtherShowPassage(QUOTE_PRICE, asPrice, price, index), null);
});

test('a performer from a show that opened months away is not an other-show signal', () => {
  const old = { ...vv, publishDate: '2016-01-05' }; // The Price opened 14 months later
  assert.equal(quoteInOtherShowPassage(QUOTE_PRICE, old, cfa, index), null);
});

test('naming another performer in a comparison is fine when this show is named in between', () => {
  const text = `${vv.fullText.slice(0, 40)}${filler(4)} The Price opened this week. Come From Away is warmer than anything Danny DeVito has done.${filler(2)}`;
  const d = { ...vv, fullText: text };
  assert.equal(quoteInOtherShowPassage('Come From Away is warmer than anything Danny DeVito has done.', d, cfa, index), null);
});

const musto = {
  showId: cfa.id, showTitle: cfa.title, publishDate: '2017-03-13', isNonReview: true, nonReviewType: 'news',
  fullText: `Charlie Hides is the oldest Drag Race contestant ever. Friday night at the Triad, his TransAtlantic Dame show confirmed that he’s gifted and riotously funny.${filler(30)}`
    + ` Not only is Come From Away a timely show about kind people welcoming foreigners, it’s also a feel good musical about 9/11. `
    + `The musical manages to tell this story without mawkish sentimentality or manipulation, keeping things moving with a fluid staging.`,
};

test('Out Magazine: the lede of a news column is rejected when the show comes up 3,900 characters later', () => {
  const r = quoteInOtherShowPassage('Friday night at the Triad, his TransAtlantic Dame show confirmed that he’s gifted and riotously funny.', musto, cfa, index);
  assert.equal(r && r.rule, 'before-show');
});

test('Out Magazine: the blurb about the show is kept', () => {
  assert.equal(quoteInOtherShowPassage('The musical manages to tell this story without mawkish sentimentality or manipulation, keeping things moving with a fluid staging.', musto, cfa, index), null);
});

test('an ordinary review that opens before it names the show is untouched', () => {
  const review = { ...musto, isNonReview: false };
  assert.equal(quoteInOtherShowPassage('Friday night at the Triad, his TransAtlantic Dame show confirmed that he’s gifted and riotously funny.', review, cfa, index), null);
});

test('hasUsableLlmQuote (shows fixture index) drops a stored other-show quote so the extractor re-extracts it', () => {
  assert.equal(guards.hasUsableLlmQuote({ ...vv, llmPullQuote: QUOTE_PRICE }), false);
  assert.equal(guards.hasUsableLlmQuote({ ...vv, llmPullQuote: "Ashley's cast moves like a single organism, and Jenn Colella is superb." }), true);
});

test('short or missing input never throws and never flags', () => {
  assert.equal(quoteInOtherShowPassage('', vv, cfa, index), null);
  assert.equal(quoteInOtherShowPassage('x', { fullText: 'short' }, cfa, index), null);
  assert.equal(quoteInOtherShowPassage('a quote long enough to matter here', { fullText: vv.fullText }, { title: '' }, index), null);
});

// Review findings (ship-check, BRO-8326)
test('a quote that cannot be placed in the article is kept even when it names another show\'s performer', () => {
  const unplaced = 'Danny DeVito is nothing like the stagey furniture dealer anyone remembers.'; // not in vv.fullText
  assert.equal(quoteInOtherShowPassage(unplaced, vv, cfa, index), null);
});

test('hasUsableLlmQuote and the rebuild path agree: the show is looked up by id when not passed', () => {
  const rec = { ...vv, showId: 'come-from-away-2017', llmPullQuote: "Ashley's cast moves like a single organism, and Jenn Colella is superb." };
  assert.equal(guards.quoteFromOtherShowPassage(rec.llmPullQuote, rec), guards.quoteFromOtherShowPassage(rec.llmPullQuote, rec, cfa));
  assert.equal(guards.quoteFromOtherShowPassage(QUOTE_PRICE, rec) === null, guards.quoteFromOtherShowPassage(QUOTE_PRICE, rec, cfa) === null);
});

test('a short own title does not hide a different show whose title merely contains it', () => {
  const rent = { id: 'rent', title: 'Rent', openingDate: '2017-03-12', cast: [] };
  const current = { id: 'current', title: 'The Current War Show', openingDate: '2017-03-16', cast: [{ name: 'Alexander Hanson' }] };
  const idx = buildEvidenceIndex([rent, current]);
  const q = "Alexander Hanson's patient, funny performance is the best thing here and it never flags.";
  const d = { showId: 'rent', showTitle: 'Rent', publishDate: '2017-03-17',
    fullText: `Rent arrives. ${filler(4)} The Current War Show is the other opening. ${q}${filler(3)}` };
  assert.equal((quoteInOtherShowPassage(q, d, rent, idx) || {}).rule, 'other-show');
});

test('an ordinal publish date ("March 17th, 2017") still lets the other-show test run', () => {
  const d = { ...vv, publishDate: 'March 17th, 2017' };
  assert.equal((quoteInOtherShowPassage(QUOTE_PRICE, d, cfa, index) || {}).rule, 'other-show');
});

test('a quote that names the other show by title and nothing of this one is rejected (live Village Voice, 2026-11-25)', () => {
  const q = "Coaxing a vital, personalized eccentricity from each of his four equally strong actors, he's come up with the best rendition of The Price since John Stix's 1979 version, with the unforgettable Joseph Buloff as the furniture dealer.";
  const d = { ...vv, fullText: vv.fullText.replace('As the play', `${q} As the play`) };
  assert.equal((quoteInOtherShowPassage(q, d, cfa, index) || {}).rule, 'other-show');
  assert.equal(quoteInOtherShowPassage(q, { ...d, showId: price.id, showTitle: price.title }, price, index), null);
});

test('a comparison that names the other title is kept when this show is named in between', () => {
  const q = 'It runs shorter and warmer than The Price, and the cast is better for it.';
  const d = { ...vv, fullText: `${vv.fullText.slice(0, 60)}${filler(4)} The Price opened this week. Come From Away is the better night out. ${q}${filler(2)}` };
  assert.equal(quoteInOtherShowPassage(q, d, cfa, index), null);
});

test('a one-word title in the quote is not an other-show signal (Caroline)', () => {
  const caroline = { id: 'caroline-2017', title: 'Caroline', openingDate: '2017-03-26', cast: [] };
  const idx = buildEvidenceIndex([caroline]);
  const q = 'Caroline is the name of the loyal servant, and she steals every scene she is in.';
  const d = { ...vv, fullText: `Caroline opens this week.${filler(4)} ${q}${filler(3)}` };
  assert.equal(quoteInOtherShowPassage(q, d, cfa, idx), null);
});

test('a title that contains this show\'s own title is not an other-show signal (Romeo and Juliet Suite)', () => {
  const suite = { id: 'rj-suite', title: 'Romeo and Juliet Suite', openingDate: '2017-03-12', cast: [] };
  const rj = { id: 'rj', title: 'Romeo and Juliet', openingDate: '2017-03-14', cast: [] };
  const idx = buildEvidenceIndex([suite, rj]);
  const q = 'Romeo and Juliet Suite stays close to the text and never loses its pace.';
  const d = { showId: 'rj-suite', showTitle: suite.title, publishDate: '2017-03-17',
    fullText: `Romeo and Juliet opens in the same week.${filler(4)} ${q}${filler(3)}` };
  assert.equal(quoteInOtherShowPassage(q, d, suite, idx), null);
});

// BRO-9268: a Theater Life (Sheward) column reviews two shows and lists both in a rating
// footer. The other show (Daddy Long Legs, Off-Broadway 2015) is not in shows.json, so
// Test 1 has no evidence; Test 3 reads the footer instead. Synthetic text, same shape.
const sa = { id: 'spring-awakening-2015', title: 'Spring Awakening', openingDate: '2015-09-27', cast: [{ name: 'Austin P. McKenzie' }, { name: 'Marlee Matlin' }], creativeTeam: [{ name: 'Michael Arden' }] };
const QUOTE_DLL = 'Fortunately, the two leads endow the roles with wit and rich voice, making this postcard-sized show bearable for an overlong two acts.';
const QUOTE_SA = 'The production is a refreshing challenge to the rigid Broadway template and feels brand new.';
const column = {
  showId: sa.id, showTitle: sa.title, publishDate: 'September 30th, 2015',
  fullText: `Spring Awakening returns in a new staging.${filler(4)} ${QUOTE_SA}${filler(3)} Michael Arden directs.\n\n`
    + `While Spring Awakening is bold, Off-Broadway's Daddy Long Legs is an unimaginative miniature.${filler(3)} Daddy employs a soupy score.\n\n`
    + `The story may have been charming once, but it lacks tension today.${filler(3)} ${QUOTE_DLL}\n\n`
    + 'Spring Awakening **** Sept. 27-Jan. 24. Brooks Atkinson Theatre, NYC. Photos: Joan Marcus\n\n'
    + 'Daddy Long Legs **Opened Sept. 28 for an open run. Davenport Theatre, NYC.',
};

test('the 150-day window includes both endpoints, and more distant shows need no title scan', () => {
  const { WINDOW_DAYS } = require('./pull-quote-other-show.js');
  const { toDateMs } = require('./date-utils.js');
  const [other] = buildEvidenceIndex([price]);
  let outsideReads = 0;
  for (const direction of [-1, 1]) {
    const edge = toDateMs(vv.publishDate) + direction * WINDOW_DAYS * 864e5;
    const near = { ...other, opening: edge };
    const far = { ...other, opening: edge + direction * 864e5, get titleLower() {
      outsideReads++;
      return other.titleLower;
    } };
    assert.equal(quoteInOtherShowPassage(QUOTE_PRICE, { ...vv }, cfa, [near])?.rule, 'other-show');
    assert.equal(quoteInOtherShowPassage(QUOTE_PRICE, { ...vv }, cfa, [far]), null);
  }
  assert.equal(outsideReads, 0);
});

test('columns without two possible ratings skip the footer pattern altogether', () => {
  const { listedShows } = require('./pull-quote-other-show.js');
  const input = [filler(60), filler(60) + ' *Opened Sept. 28'];
  const exec = RegExp.prototype.exec;
  let scans = 0;
  RegExp.prototype.exec = function (s) {
    if (input.includes(s)) scans++;
    return exec.call(this, s);
  };
  try {
    for (const text of input) assert.equal(listedShows(text), null);
  } finally {
    RegExp.prototype.exec = exec;
  }
  assert.equal(scans, 0);
});

test('two one-star ratings still identify the other show, including after Unicode folding', () => {
  for (const star of ['*', '＊']) {
    const fullText = column.fullText.replace(/\*+/g, star);
    const data = { ...column, fullText };
    assert.equal(quoteInOtherShowPassage(QUOTE_DLL, data, sa, buildEvidenceIndex([sa]))?.rule, 'listed-other-show');
    assert.equal(quoteInOtherShowPassage(QUOTE_SA, data, sa, buildEvidenceIndex([sa])), null);
  }
});

test('BRO-9268: a quote from the other listed show of a footer-listed column is rejected, with no shows.json evidence', () => {
  const r = quoteInOtherShowPassage(QUOTE_DLL, column, sa, buildEvidenceIndex([sa]));
  assert.equal(r && r.rule, 'listed-other-show');
  assert.match(r.detail, /Daddy Long Legs/);
});

test('BRO-9268: the same column keeps a quote from this show\'s own part', () => {
  assert.equal(quoteInOtherShowPassage(QUOTE_SA, column, sa, buildEvidenceIndex([sa])), null);
});

test('BRO-9268: a framing sentence next to this show\'s title is kept (Iceman / Saint Joan lede)', () => {
  const q = 'But their current incarnations fall short of their full, devastating potential.';
  const d = { ...column, fullText: `Masterworks Spring Awakening and Daddy Long Legs are both on stage. ${q}${filler(8)}\n\n`
    + 'Spring Awakening **** Sept. 27-Jan. 24. NYC.\n\nDaddy Long Legs **Opened Sept. 28. NYC.' };
  assert.equal(quoteInOtherShowPassage(q, d, sa, buildEvidenceIndex([sa])), null);
});

test('BRO-9268: no footer listing two shows, no Test 3 (an ordinary review comparing to another show)', () => {
  const d = { ...column, fullText: column.fullText.replace(/\n\nDaddy Long Legs \*\*Opened[^]*$/, '') };
  assert.equal(quoteInOtherShowPassage(QUOTE_DLL, d, sa, buildEvidenceIndex([sa])), null);
});

test('BRO-9268: the stored-record path (hasUsableLlmQuote) rejects the other show\'s quote', () => {
  assert.equal(guards.hasUsableLlmQuote({ ...column, llmPullQuote: QUOTE_DLL }), false);
});

test('BRO-9268 review: a half-star footer (***½, folded to 1⁄2) still lists the show', () => {
  const d = { ...column, fullText: column.fullText.replace('Daddy Long Legs **Opened', 'Daddy Long Legs **½ Opened') };
  assert.equal(quoteInOtherShowPassage(QUOTE_DLL, d, sa, buildEvidenceIndex([sa])).rule, 'listed-other-show');
});

test('BRO-9268 review: a quote that spans a line break in the article is still placed', () => {
  const words = QUOTE_DLL.split(' ');
  const d = { ...column, fullText: column.fullText.replace(QUOTE_DLL, `${words.slice(0, 6).join(' ')}\n${words.slice(6).join(' ')}`) };
  assert.equal(quoteInOtherShowPassage(QUOTE_DLL, d, sa, buildEvidenceIndex([sa])).rule, 'listed-other-show');
});

test('BRO-9268 review: a comparison late in this show\'s own paragraph does not start the other show\'s part', () => {
  const q = 'The ensemble sings with a fierce, unified voice that carries the whole evening.';
  const d = { ...column, fullText: `Spring Awakening returns.${filler(2)}\n\nThe second act is stronger.${filler(3)} It outshines Daddy Long Legs by a mile. ${q}${filler(2)}\n\n`
    + 'Off-Broadway, Daddy Long Legs opens.\n\nSpring Awakening **** Sept. 27-Jan. 24. NYC.\n\nDaddy Long Legs **Opened Sept. 28. NYC.' };
  assert.equal(quoteInOtherShowPassage(q, d, sa, buildEvidenceIndex([sa])), null);
});

test('BRO-9268 review: a word two listed titles share is an alias of neither', () => {
  const { listedShows } = require('./pull-quote-other-show.js');
  const t = 'American Buffalo is back. American Utopia too.\n\nAmerican Buffalo *** Opened Apr. 14. NYC.\n\nAmerican Utopia **** Opened Oct. 20. NYC.';
  const r = listedShows(t);
  assert.deepEqual(r.shows.map((sh) => sh.words), [['Buffalo'], ['Utopia']]);
});

test('BRO-9268 review: a one-word alias that opens a sentence is not a mention of the other show', () => {
  const q = 'The cast finds new depths in every scene, and the score has never sounded better.';
  const d = { ...column, fullText: `Spring Awakening returns.${filler(2)} Daddy Long Legs opens too.${filler(2)}\n\nSpring Awakening, the main event, thrills.${filler(3)} Daddy, as one character cries, will not come home.${filler(5)} ${q}${filler(2)}\n\n`
    + 'Spring Awakening **** Sept. 27-Jan. 24. NYC.\n\nDaddy Long Legs **Opened Sept. 28. NYC.' };
  assert.equal(quoteInOtherShowPassage(q, d, sa, buildEvidenceIndex([sa])), null);
});
