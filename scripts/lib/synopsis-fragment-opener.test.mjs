// BRO-10025: 156 live synopses opened mid-sentence or stopped at an abbreviation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isValidSynopsis, classifyBadSynopsis, synopsisFragmentReason, cutToLastSentence } = require('./synopsis-validation');
const { trimToSynopsis, extractPlotSection } = require('./wikipedia-synopsis-match');
const { tidySynopsisText, setSynopsis } = require('./synopsis-source');
const { synopsisStoryProblems } = require('./synopsis-story-audit');

const PAD = ' A family gathers at the old house and learns what their father hid from them.';

test('a synopsis that opens mid-sentence is refused by every gate', () => {
  for (const text of [
    `takes place in 1979 New York on the opening night of a floating casino.${PAD}`,
    `by A. R. Gurney, starring two actors at a table.${PAD}`,
    `, a playwright, is not writing.${PAD}`,
    `Plus a sing-along after the show for the whole audience.${PAD}`,
  ]) {
    assert.equal(synopsisFragmentReason(text), 'fragment-opener', text);
    assert.equal(isValidSynopsis(text), false, text);
    assert.deepEqual(classifyBadSynopsis({ title: 'Some Show', synopsis: text }), { bad: true, reason: 'invalid' });
    assert.ok(synopsisStoryProblems({ title: 'Some Show', synopsis: text }, () => null).hard.includes('fragment-opener'));
  }
});

test("a title that is itself lowercase or starts with 'And' is not a fragment", () => {
  for (const [title, text] of [
    ['yo ho.', `yo ho. is a play about two pirates.${PAD}`],
    ['how to roll a blunt', `how to roll a blunt is a dramedy about two friends.${PAD}`],
    ['[title of show]', `[title of show] follows two writers.${PAD}`],
    ['And Then There Were None', `And Then There Were None follows ten strangers.${PAD}`],
  ]) {
    assert.equal(synopsisFragmentReason(text, title), null, title);
    assert.equal(isValidSynopsis(text, { title }), true, title);
  }
  assert.equal(synopsisFragmentReason(`Andy and Orla meet at a dance.${PAD}`), null);
});

test('a synopsis cut at an abbreviation is refused, real endings are kept', () => {
  assert.equal(synopsisFragmentReason('The parish beadle in the workhouse is Mr.'), 'cut-at-abbreviation');
  assert.equal(synopsisFragmentReason('It is based on the 1939 poetry collection by T. S.'), 'cut-at-abbreviation');
  for (const ok of ['The family moves to Washington, D.C.', 'Two soldiers meet in World War I.', 'He meets Martin Luther King Jr.', 'It is set in the U.S.']) {
    assert.equal(synopsisFragmentReason(ok), null, ok);
  }
  assert.equal(synopsisFragmentReason('A true story told in lip sync, Dana H.', 'Dana H.'), null);
  assert.equal(synopsisFragmentReason('He sets out to catch the ruthless detective L.'), null);
  assert.equal(cutToLastSentence('Oliver asks for more. He is taken away by Mr. Bumble and'), 'Oliver asks for more.');
});

test('teaser cuts and event-listing text are refused', () => {
  assert.equal(synopsisFragmentReason('Three sisters go home and find the [...]'), 'teaser-cut');
  assert.equal(synopsisFragmentReason('Three sisters go home and find the...'), 'teaser-cut');
  assert.equal(synopsisFragmentReason('When: Friday. Listed admission: $35.'), 'listing-boilerplate');
});

test('trimToSynopsis keeps initials, titles and exclamation-mark titles whole', () => {
  const eliot = 'Cats is a sung-through musical based on the 1939 poetry collection Old Possum\'s Book of Practical Cats by T. S. Eliot. A tribe of cats gather one night.';
  assert.equal(trimToSynopsis(eliot, 'Cats'), eliot);
  const disaster = 'Disaster! takes place in 1979 New York on the opening night of a floating casino. Mr. Tony sold it cheaply.';
  assert.equal(trimToSynopsis(disaster, 'Disaster!'), disaster);
  const long = `${'A family gathers at the old house and learns a secret. '.repeat(12)}`.trim();
  const out = trimToSynopsis(long, 'X');
  assert.ok(out.length >= 250 && out.length <= 500 && out.endsWith('secret.'));
  assert.equal(trimToSynopsis(`${'word '.repeat(120)}end.`, 'X'), '');
});

test('an infobox whose template closes mid-line leaves nothing in the lead', () => {
  const wikitext = `{{Infobox play
| name = The Visit
| writer = {{ubl|A
}}
| premiere_date = 1956
}}
'''The Visit''' is a 1956 tragicomic play about a rich woman who returns to her ruined home town and offers it a fortune in exchange for one man's life.

== Background ==
Text.`;
  assert.match(extractPlotSection(wikitext), /^The Visit is a 1956/);
});

test('setSynopsis tidies scraped markup and leaves hand-written text alone', () => {
  assert.equal(tidySynopsisText('Love &amp; loss &mdash; in __Paris__ ( ) , at last.'), 'Love & loss \u2014 in Paris, at last.');
  assert.equal(tidySynopsisText('She waits . . . and waits.'), 'She waits . . . and waits.');
  const show = {};
  setSynopsis(show, 'Two  friends &amp; a dog.', 'wikipedia');
  assert.equal(show.synopsis, 'Two friends & a dog.');
});

test('review fixes: titles reach the shared gate, more abbreviations, no saved cut', () => {
  const { gateScrapedSynopsis } = require('./synopsis-fact-check');
  const ctx = { awardsByShow: {}, showsById: {} };
  assert.equal(gateScrapedSynopsis({ title: 'yo ho.' }, `yo ho. is a play about two pirates.${PAD}`, ctx).ok, true);
  assert.equal(gateScrapedSynopsis({ title: 'X' }, 'Three sisters go home to the family farm and are met by the&hellip;', ctx).reason, 'invalid');
  assert.equal(synopsisFragmentReason('He serves under Col.'), 'cut-at-abbreviation');
  assert.equal(synopsisFragmentReason('The father wants his children to read more.'), null);
  assert.equal(synopsisFragmentReason('Three sisters go home. Read more &raquo;'), 'teaser-cut');
  assert.equal(cutToLastSentence('Lucas Hnath tells the true story of Dana H.', 'Dana H.'), 'Lucas Hnath tells the true story of Dana H.');
  const army = `${'A family gathers at the old house and learns a secret. '.repeat(5)}He serves under Col. Nathan Jessup at the base.`;
  assert.doesNotMatch(trimToSynopsis(army, 'X'), /Col\.$/);
  assert.equal(trimToSynopsis('A family discovers a secret. Their father tells them that', 'X'), 'A family discovers a secret.');
  assert.equal(tidySynopsisText('A new staging of Macbeth ().'), 'A new staging of Macbeth.');
});
