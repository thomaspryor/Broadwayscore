// BRO-10419: the scorer lost the end of about 4,200 live reviews. The trailing-junk cut read ordinary
// sentences as page furniture and dropped everything after them, usually with the critic's verdict in it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { cleanText, stripTrailingJunk } = require('../../scripts/lib/text-quality.js');
const { startsWithProse } = require('../../scripts/lib/prose-tail.js');
const { isCutVerdictScore, CUT_VERDICT_FIX_AT, CUT_VERDICT_RESCORE_REASON } = require('../../scripts/lib/rescore-flagging.js');

const BODY = 'The staging is spare and the company works hard through a long first act that never quite settles. '.repeat(8).trim();
const VERDICT = 'By the last scene the evening has earned its applause, and nobody in the house seemed ready to leave.';

// Every marker the cut looks for, written the way critics write it.
const PROSE = {
  'colon after a capitalised opening': 'The second act is different: Everyone slows down and the play finally starts to breathe in the quiet scenes.',
  'colon after an abbreviation': 'The songs are by J.D. Sample and Peter Example: In a corner of the stage a small band plays throughout.',
  'colon, then names': 'The two leads are superb: Jane Example is weary but quick with a joke, and Peter Sample is gentle yet hard to read.',
  related: 'The jokes related to the family business are the best thing in a script that often looks for easier laughs.',
  recommended: 'It is highly recommended to anyone who likes a comedy with a sting in its tail and a heart underneath.',
  'more:': 'The staging is clever, but there is more: it lets the audience sit with the quiet and hear what the family cannot say.',
  'Advertisement between paragraphs': '\nAdvertisement\nThe cast and the onstage band work hard and the director does his best to breathe life into a thin story.',
  'Read more between paragraphs': '\nRead more\nThe second half is looser and funnier, and it finally lets the two leads play against each other.',
  'Tickets as a word in a line': '\nThrough May 1945 the family waits for news, and the play finds its best writing in those long silences.',
};

for (const [name, sentence] of Object.entries(PROSE)) {
  test(`prose is kept: ${name}`, () => {
    const out = cleanText(`${BODY} ${sentence} ${VERDICT}`);
    assert.ok(out.endsWith(VERDICT), `lost the verdict: ...${out.slice(-120)}`);
  });
}

test('the verdict itself is not cut between two words', () => {
  assert.match(cleanText(`${BODY} This one is HIGHLY RECOMMENDED: go.`), /HIGHLY RECOMMENDED/);
});

test('the critic is kept after a photo credit or a quoted exchange', () => {
  const credit = `Photograph: Jane Doe/the Gazette The youngest sister, who tells the story, wants her family to be better understood. ${VERDICT}`;
  assert.ok(cleanText(`${BODY} ${credit}`).endsWith(VERDICT));
  const quoted = `Anna: You did? Peter: That is the one I mean. The score is full of songs that land with real warmth and wit. If you can forgive a thin plot the production offers a good deal of pleasure. ${VERDICT}`;
  assert.ok(cleanText(`${BODY} ${quoted}`).endsWith(VERDICT));
});

const FURNITURE = {
  'headline list': 'Review: A New Hamlet Hollywood Stars Return to Broadway Tony Awards Predictions 2026 Best Shows to See Now in New York City This Fall Season Guide',
  credits: 'Directed by: Jane Smith Set Design: John Jones Costume Design: Mary Brown Lighting Design: Paul Green',
  'photo credit after the booking line': 'Sample Lantern is at the Lyric Theatre through June 9. Photo credit: Sample Lantern on Broadway. This gripping tale tells the story of a girl who comes home to find the house empty and the lights on.',
  'ticket line': '\nTickets are available in person at the box office, by calling 312-335-1650 or at www.example.org .',
  'related stories': 'Related Stories City Council Votes On Budget, Officials Say New Cafe Opens Downtown This Winter',
  'recommended age': '\nTickets: $40. The recommended age for Hamlet is 12 and up.',
};
for (const [name, tail] of Object.entries(FURNITURE)) {
  test(`page furniture is still cut: ${name}`, () => {
    const out = cleanText(`${BODY} ${VERDICT} ${tail}`);
    assert.ok(out.length < `${BODY} ${VERDICT} ${tail}`.replace(/\s+/g, ' ').length - 25, out.slice(-160));
    assert.ok(out.includes(VERDICT));
  });
}

test('a later furniture marker still cuts after a kept sentence', () => {
  const out = cleanText(`${BODY} ${PROSE['colon after a capitalised opening']} ${VERDICT} Directed by: Jane Smith Set Design: John Jones Costume Design: Mary Brown`);
  assert.ok(out.endsWith(VERDICT), out.slice(-120));
});

test('an aside with the word credit stays; a credit in brackets goes', () => {
  assert.match(cleanText(`${BODY} She is (to her great credit) never dull. ${VERDICT}`), /to her great credit/);
  assert.doesNotMatch(cleanText(`${BODY} (Photo: Joan Marcus) ${VERDICT}`), /Joan Marcus/);
  // An unclosed bracket used to swallow text up to the next closing one.
  assert.match(cleanText(`${BODY} (Photo: Joan Marcus ${BODY} ${VERDICT} (at last) ${VERDICT}`), /staging is spare.*staging is spare/);
});

test('long input without a match stays fast', () => {
  const t = Date.now();
  startsWithProse(`${'Word '.repeat(4000)}: ${'word '.repeat(4000)}`);
  stripTrailingJunk(`${BODY} ${'Some Words Here: And. '.repeat(400)}`);
  assert.ok(Date.now() - t < 2000);
});

test('isCutVerdictScore picks only model scores that lost their ending', () => {
  const cut = `${BODY} ${PROSE['colon after a capitalised opening']} ${VERDICT} ${VERDICT}`;
  const base = {
    showId: 'x-2020', assignedScore: 43, scoreSource: 'llm-v6', contentTier: 'complete', fullText: cut,
    llmMetadata: { scoredAt: '2026-06-01T00:00:00Z', textSource: { type: 'fullText', status: 'complete' } },
  };
  assert.equal(isCutVerdictScore(base), true);
  assert.equal(isCutVerdictScore({ ...base, fullText: `${BODY} ${VERDICT}` }), false);
  assert.equal(isCutVerdictScore({ ...base, humanReviewScore: 66 }), false, 'a score set by hand is never replaced');
  assert.equal(isCutVerdictScore({ ...base, _locked: true }), false);
  assert.equal(isCutVerdictScore({ ...base, needsRescore: true }), false);
  assert.equal(isCutVerdictScore({ ...base, scoreSource: 'explicit-rating' }), false);
  assert.equal(isCutVerdictScore({ ...base, rescoreReason: CUT_VERDICT_RESCORE_REASON }), false);
  assert.equal(isCutVerdictScore({ ...base, llmMetadata: { ...base.llmMetadata, scoredAt: CUT_VERDICT_FIX_AT } }), false);
});

test("another article's teaser is cut even when its title is a sentence", () => {
  const teaser = 'Related: The production tells a moving story about a family finding its way home.';
  assert.ok(cleanText(`${BODY} ${VERDICT} ${teaser}`).endsWith(VERDICT));
});

test('a credits block stays cut when ordinary sentences follow it', () => {
  const bio = 'Review by: Jane Example Jane has written about theatre for many years and lives by the sea. She likes long plays and short intervals more than anything. She is always happy to sit in the back row of the stalls.';
  assert.ok(cleanText(`${BODY} ${VERDICT} ${bio}`).endsWith(VERDICT));
});

test('damage from the old photo-credit rule is found too, not only the marker cut', () => {
  const open = `${BODY} (Photo: Joan Marcus ${BODY} ${VERDICT} (at last) ${VERDICT}`;
  assert.ok(cleanText(open).length - cleanText(open, { legacyCuts: true }).length > 500);
});

test('a comment form or blog footer after the kept prose is cut', () => {
  for (const footer of [
    'Leave a Reply Your email address will not be published. Name * Email * I loved this show. It made me cry twice. My sister hated every minute of it.',
    'Post navigation Older Newer',
    'Recent Articles SAMPLE LANTERN Tickets On Sale 8/13/2026 Reader Reviews To post a comment, you must register and login.',
    'Filed Under: Reviews, Theatre',
    '© 2026 Example Media. All rights reserved.',
  ]) {
    const out = cleanText(`${BODY} ${PROSE['colon after a capitalised opening']} ${VERDICT} ${footer}`);
    assert.ok(out.endsWith(VERDICT), `${footer.slice(0, 20)}: ...${out.slice(-80)}`);
  }
});

test('the age line is a booking note, not a verdict', () => {
  assert.doesNotMatch(cleanText(`${BODY} ${VERDICT} The show is recommended for ages 6 and older. Tickets from $20 at the box office.`), /ages 6/);
});

test('captions with the credit last, or a bracket inside, are removed', () => {
  for (const c of ['(Jane Doe photo)', '(Photo of the cast by Jane Doe)', '(Courtesy of the Example Theater)', '(Photo by Jane Doe (left))']) {
    assert.doesNotMatch(cleanText(`${BODY} ${c} ${VERDICT}`), /Doe|Example/, c);
  }
  assert.match(cleanText(`${BODY} (she burns every photo) ${VERDICT}`), /every photo/);
});

// The same fault when a fetched page is SAVED: there the lost text cannot be read again later.
const saved = require('../../scripts/lib/text-cleaning.js');
const SAVED_PROSE = {
  'is now playing at the': 'Everyone is now playing at the level the two leads set on opening night, and the smaller parts finally land.',
  'become a member': 'He wants to become a member of the secret police, but by the time he grows up the job has lost its shine.',
  'read more, on one line': `READ MORE: Another Show review: A starry cast But even more delightful are two of the supporting players, who earn every laugh they get. ${BODY.slice(0, 300)}`,
  'on Twitter': 'Strangers follow Anna on Twitter: that is the joke of the second act, and it gets funnier every time it returns.',
};
for (const [name, sentence] of Object.entries(SAVED_PROSE)) {
  test(`saving keeps the review: ${name}`, () => {
    const out = saved.stripTrailingJunk(`${BODY} ${BODY} ${sentence} ${VERDICT}`);
    assert.ok(out.endsWith(VERDICT), `lost the verdict: ...${out.slice(-120)}`);
  });
}

test('saving still cuts the same words when they are page furniture', () => {
  for (const junk of [
    '\nRead more: Ten shows to see this spring',
    '\nRead more: Culture Theatre Facebook Twitter email Print Support Example News. '.padEnd(600, 'Keep journalism free. '),
    ' Example is now playing at the Sample Theatre until 27 July. Performance times vary.',
    '\nBecome a Member Members get free entry and the first chance to book.',
    '\nALREADY A MEMBER? LOG IN HERE',
    '\nFOLLOW JANE DOE ON TWITTER: @janedoe',
    '\nFollow Jane Doe on Twitter: @janedoe Ticket offers this week.',
    '\nCopyright 2014 Example Media Company, LLC. All rights reserved.',
    '\nRelated Articles\nAnother Show review\nA Third Show extends',
    '\nAlready a subscriber? Sign in to manage your subscription and newsletters.',
    '\nSubscribe to our newsletter for tickets and offers every week in your inbox.',
  ]) {
    const out = saved.stripTrailingJunk(`${BODY} ${BODY} ${VERDICT}${junk}`);
    assert.ok(out.endsWith(VERDICT), `kept furniture: ...${out.slice(-120)}`);
  }
});
