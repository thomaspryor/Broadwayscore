// BRO-8350: "Quality: star-vs-score mismatch" kept coming back. The last two causes were scales, not star counts: the
// rating vote stored a scale the models had guessed (and the save guard undid it, every run), and Bloomberg's own
// printed key was never read. Tests the real modules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([])); // no live show data in this batch
const { starKeyScale, onPrintedScale } = require('../../scripts/lib/printed-star-scale.js');
const { decide, applyVerdict } = require('../../scripts/lib/rating-vote-settlement.js');
const { correctFullRuns, fullRunCorrection } = require('../../scripts/lib/full-run-star.js');
const P = require('../../scripts/lib/page-rating-policy.js');
const { storedTextView } = require('../../scripts/lib/page-rating-view.js');
const { starDoubtSettled, applyVerdict: applyDoubt } = require('../../scripts/lib/star-doubt-settlement.js');

const BODY = 'The cast is strong and the second act drags. '.repeat(20);
const KEY4 = '\n\nWhat the Stars Mean:\n**** Do Not Miss\n*** Excellent\n** Average\n* Poor\n(No stars) Worthless';
const KEY5 = '\n\nWhat the Stars Mean:\n*****  Fantastic\n****   Excellent\n***    Good\n**     So-So\n*      Poor';
const rec = (over = {}) => ({ showId: 'burn-this-2019', outletId: 'theater-life', url: 'https://theaterlife.com/x', originalScore: '2/5 stars',
  assignedScore: 42, contentTier: 'complete', llmScore: { score: 42 }, fullText: `${BODY}Burn This ** April 16. Hudson Theater.`, ...over });
const votes = (rating, quote, n = 3) => Array.from({ length: n }, (_, i) => ({ model: `m${i}`, verdict: { rating, quote } }));

test('the outlet\'s own key gives the scale, and a column of rated shows is not a key', () => {
  assert.equal(starKeyScale(`${BODY}Rating: ***${KEY4}`), 4);
  assert.equal(starKeyScale(`${BODY}Rating: ****${KEY4}`), 4, 'the rating before the key can be as long as its top');
  assert.equal(starKeyScale(`${BODY}Rating: ***${KEY5}`), 5);
  assert.equal(starKeyScale(storedTextView(`${BODY}Rating: ***${KEY4}`).view), 4, 'also after the stars are counted for the models');
  assert.equal(starKeyScale('Hamlet **** Macbeth *** Othello ** King Lear * all at the Globe'), null);
  assert.equal(starKeyScale('Good People **** The Good Person *** Fences ** Doubt *'), null);
  assert.equal(starKeyScale(`${BODY}Rating: ****`), null);
  assert.equal(starKeyScale(null), null);
});

test('a scale the models guessed never replaces the outlet\'s (Burn This, Theater Life)', () => {
  assert.equal(decide(rec(), votes('2/4', 'Burn This **')).result, 'confirmed');
  const other = decide(rec({ originalScore: '4/5 stars' }), votes('2/4', 'Burn This **'));
  assert.deepEqual([other.result, other.printed], ['corrected', '2/5'], 'the count is news, its scale is not');
  // Unregistered outlet: the scale on record is the better evidence.
  assert.equal(decide(rec({ outletId: 'no-such-outlet' }), votes('2/4', 'Burn This **')).result, 'confirmed');
});

test('a scale the text states or draws still counts', () => {
  const said = rec({ outletId: 'no-such-outlet', fullText: `${BODY}Burn This: 2 stars out of 4` });
  assert.equal(decide(said, votes('2/4', '2 stars out of 4')).printed, '2/4');
  assert.equal(onPrintedScale({ outletId: 'x', fullText: `${BODY}★★☆☆` }, '2/4', '★★☆☆', { recorded: '2/5' }), '2/4');
  assert.equal(onPrintedScale({ outletId: 'x', fullText: BODY }, 'B+', 'B+'), 'B+');
  assert.equal(onPrintedScale({ outletId: 'x', fullText: BODY }, '8/10', '8/10'), '8/10');
});

test('what the vote stores is what the save guard keeps, so no review is asked again every run (Junk, Purlie Victorious)', () => {
  const texts = { bare: `${BODY}Junk **** Nov. 2 to Jan. 7.`, key4: `${BODY}Rating: ****${KEY4}`, key5: `${BODY}Rating: ****${KEY5}`, said: `${BODY}four stars out of four` };
  for (const [name, fullText] of Object.entries(texts)) {
    for (const outletId of ['theater-life', 'chicago-sun-times', 'no-such-outlet']) {
      for (const originalScore of ['4/5 stars', '4/4', '3/5 stars']) {
        const d = rec({ outletId, originalScore, fullText });
        const v = decide(d, votes('4/4', name === 'said' ? 'four stars out of four' : '****'));
        assert.notEqual(v.result, 'failed');
        applyDoubt(d, v);
        const stored = d.originalScore;
        correctFullRuns(d);
        if (v.result === 'corrected') assert.equal(d.originalScore, stored, `${name} ${outletId} ${originalScore}: the guard undid the vote`);
        if (v.result === 'corrected') assert.ok(starDoubtSettled(d), `${name} ${outletId} ${originalScore}: would be asked again`);
      }
    }
  }
});

test('four stars under a four-star key is a perfect score, whatever the outlet does today (Time Stands Still, Bloomberg)', () => {
  const d = rec({ outletId: 'bloomberg', originalScore: '4/5 stars', fullText: `${BODY}Rating: ****${KEY4}` });
  const v = decide(d, votes('4/4', 'Rating: ****'));
  assert.deepEqual([v.result, v.printed], ['corrected', '4/4']);
  applyVerdict(d, v);
  assert.equal(fullRunCorrection(d, d.originalScore), null);
  assert.equal(fullRunCorrection({ fullText: `Rating: ****${KEY5}` }, '4/4', { starScale: 4 }), '4/5 stars');
});

test('the page reader stores a rating on the key\'s scale, not on the scale of the outlet\'s other reviews (Bloomberg 2010-2012)', () => {
  const read = (key) => {
    const { view } = storedTextView(`${BODY}Rating: ***${key}`);
    const shown = P.shownScale(null, 'Rating: ***', view, 3);
    return P.storable({ rating: 3, ...(shown ? { shownScale: shown } : {}) }, { read: 20, printed: 20, scales: { 5: 9 }, top: 5, above4: 3, iconValues: new Set() }, null).value;
  };
  assert.equal(read(KEY4), '3/4 stars');
  assert.equal(read(KEY5), '3/5 stars');
});

test('the scale on record never turns a bare run into a perfect score', () => {
  const d = rec({ outletId: 'no-such-outlet', originalScore: '3/4 stars', fullText: `${BODY}Junk **** Nov. 2.` });
  for (const said of ['4/5', '4/4']) {
    const read = onPrintedScale(d, said, 'Junk ****', { recorded: d.originalScore });
    assert.match(read, /^4\/5/, said);
    assert.equal(fullRunCorrection(d, read), null, 'the save guard keeps it');
    assert.equal(decide(d, votes(said, 'Junk ****')).result, 'confirmed', 'same score band as 3/4: nothing to store');
  }
  assert.equal(onPrintedScale({ outletId: 'x', fullText: `${BODY}****` }, '4/5', '****', { starScale: 4 }), '4/4', 'a registered four-star outlet');
});

test('the lower rows of a five-star key are not a four-star key', () => {
  assert.equal(starKeyScale('***** Heaven\n**** Excellent\n*** Good\n** Fair\n* Poor'), 5);
  assert.equal(starKeyScale('***** Heaven\n**** Lovely\n*** Good\n** Fair\n* Poor'), null);
  assert.equal(starKeyScale(`***** ${'a label too long to be part of the key '.repeat(2)}\n**** Excellent\n*** Good\n** Fair\n* Poor`), null);
  assert.equal(starKeyScale(`Rating: *****\n${BODY}${KEY4}`), 4, 'five stars far above belong to something else');
});

test('the save guard reads the key where the vote does, in a record that holds only an excerpt', () => {
  const d = rec({ outletId: 'bloomberg', originalScore: '4/5 stars', fullText: null, excerpt: `${BODY}Rating: ****${KEY4}` });
  const v = decide(d, votes('4/4', 'Rating: ****'));
  assert.equal(v.printed, '4/4');
  assert.equal(fullRunCorrection(d, v.printed, { starScale: 5 }), null);
});
