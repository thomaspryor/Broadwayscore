// BRO-9443: a Theatre Record review's text ran on into the next production's
// pages (its caption and prose, or its section opener), so the scoreability
// check rejected the whole file as wrong_show / wrong_production. All prose
// here is invented; the shapes follow the masked issue skeletons.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { parsePdfReviews, parseRawPdfReviews, parseDefaultPdfReviews, cutAtProductionHeader, hasProductionHeaderBleed, isDateLine } = createRequire(import.meta.url)('./tr-pdf-parse.js');

const PAD = ' '.repeat(60);
const ALPHA_1 = [
  'Alpha Road opens with a kitchen table and a ringing phone, and the evening',
  'never quite recovers its nerve after that bright start. The cast work hard.',
  'By the interval the jokes have thinned, but the final scene lands softly.',
];
const GAMMA_PROSE = [
  'the puppets wobble on their strings while the narrator hums a lullaby, and',
  'the children in the front row gasp each time the paper moon rises again.',
];
const ALPHA_2 = [
  'A modest domestic comedy that knows its limits and mostly stays inside them.',
  'The lead brings a dry warmth to every scene, and the set is a small marvel.',
  'It is not a great night out, but it is a kind one, and that counts for a lot.',
];

// Two adjacent reviews of ALPHA ROAD in a 2021-style issue. The first runs
// onto a page captioned GAMMA NIGHTS (another production's review continuing);
// the second runs into the next production's section opener, whose title shares
// its line with the Goto link and has no "Previews / Opens" line of its own.
const ISSUE = [
  `${PAD}Reviews`,
  'ALPHA ROAD',
  'THE GUARDIAN',
  '02 July 2021',
  'Alex Critic',
  '',
  ...ALPHA_1,
  'GAMMA NIGHTS',
  ...GAMMA_PROSE,
  'THE TIMES',
  '03 July 2021',
  'Sam Critic',
  '',
  ...ALPHA_2,
  'BETA STREET                                  Goto',
  'Reprints of the reviews from',
  'printed media are reproduced',
  'on the pages following the',
  'relevant cast / technical information.',
].join('\n');

test('two adjacent reviews yield two clean texts (foreign caption, Goto opener)', () => {
  const reviews = parsePdfReviews(ISSUE, 'Alpha Road');
  assert.deepEqual(reviews.map(r => r.outlet), ['The Guardian', 'The Times']);
  assert.equal(reviews[0].fullText, ALPHA_1.join('\n'));
  assert.equal(reviews[1].fullText, ALPHA_2.join('\n'));
});

test('an info line after another column\'s words still cuts the review', () => {
  const lines = [...ALPHA_1, 'DELTA', 'Based on a story by SOMEONE ELSE', 'Small Theatre, London',
    'Not Yet                    Previews / Opens', '25 September 2021'];
  assert.deepEqual(cutAtProductionHeader(lines, 'Alpha Road'), ALPHA_1);
  assert.equal(hasProductionHeaderBleed(lines.join('\n')), true);
});

test('Goto on its own line, before or after the title, cuts at the block', () => {
  assert.deepEqual(cutAtProductionHeader([...ALPHA_1, 'Goto', 'BETA STREET', 'REVIEWS'], 'Alpha Road'), ALPHA_1);
  assert.deepEqual(cutAtProductionHeader([...ALPHA_1, 'BETA STREET', 'Goto Index', 'LONDON, A THEATRE'], 'Alpha Road'), ALPHA_1);
});

test('historical header: a title wrapped after a colon, and a run closing next year', () => {
  const colon = [...ALPHA_1, 'SMALL HALL', '04- 14 March 2015', 'OMEGA ONE:', 'THE SEQUEL', 'A new piece by NOBODY'];
  assert.deepEqual(cutAtProductionHeader(colon, 'Alpha Road'), ALPHA_1);
  const spans = [...ALPHA_1, 'PLAYHOUSE', '28 Nov 2018 – 02 Mar 2019', 'EPSILON', 'Musical with book by NOBODY'];
  assert.deepEqual(cutAtProductionHeader(spans, 'Alpha Road'), ALPHA_1);
});

test('a review date with the space after the day dropped is still a date', () => {
  assert.equal(isDateLine('08July 2021'), true);
  const text = [`${PAD}Reviews`, 'ALPHA ROAD', 'THE GUARDIAN', '02 July 2021', 'Alex Critic', '', ...ALPHA_1,
    'THE STAGE', '08July 2021', 'Jo Critic', '', ...ALPHA_2].join('\n');
  const reviews = parsePdfReviews(text, 'Alpha Road');
  assert.deepEqual(reviews.map(r => r.fullText), [ALPHA_1.join('\n'), ALPHA_2.join('\n')]);
});

test('caps lines that are not a foreign caption leave the review whole', () => {
  const keep = (lines, title = 'Alpha Road') => assert.deepEqual(cutAtProductionHeader(lines, title), lines);
  // Our own page-top caption.
  keep([...ALPHA_1, 'ALPHA ROAD', ...ALPHA_2]);
  // A review's caps lead-in running on into its first line.
  keep([...ALPHA_1, 'GURNEY', "PLUMB'S comedy opens on a bare stage with a single chair."]);
  // A venue above its run dates, column-interleaved with prose.
  keep([...ALPHA_1, 'AMBASSADORS', 'the evening ends in a hush.', '12 June - 01 September 2018', 'ALPHA ROAD']);
  // The tail of a bracketed aside, and a caps phrase broken over lines.
  keep([...ALPHA_1, '(also on ALPHA', 'ROADS)', ...ALPHA_2]);
  keep([...ALPHA_1, 'you want to shout PULL THEM', 'UP AND WALK!\u2019', ...ALPHA_2]);
  // An unlisted masthead or a web page's section word.
  keep([...ALPHA_1, 'SUNDAY EXPRESS', 'meant.', ...ALPHA_2]);
  keep([...ALPHA_1, 'REVIEW', 'Alpha Road', ...ALPHA_2]);
  // A caps line among the first lines is header matter, judged elsewhere.
  keep(['26.11.52', 'AMBASSADORS', 'Cecil Critic', ...ALPHA_2]);
});

test('BRO-9443 review: a caps acronym wrapped mid-sentence is not a foreign caption', () => {
  const { cutAtProductionHeader } = createRequire(import.meta.url)('./tr-pdf-parse.js');
  const lines = ['The staging is brisk and the cast hold the room for the whole', 'first half, and the designer has clearly worked closely with the', 'director on a set that never gets in the way of the story, as the', 'critic for the', 'BBC', '', 'He then went on to praise the lead.'];
  assert.equal(cutAtProductionHeader(lines, 'Alpha Road').length, lines.length);
});

test('BRO-9443 review: an in-review caps heading over text that names our show is kept; Goto bleed is detected', () => {
  const { cutAtProductionHeader, hasProductionHeaderBleed } = createRequire(import.meta.url)('./tr-pdf-parse.js');
  const lines = ['Alpha Road is a quiet piece and the cast do it justice across the evening.', 'The staging is brisk and the designer keeps the stage clear for the story.', 'It earns its slow first act with a sharp second one.', '', 'A NEW BEGINNING', 'The second act of Alpha Road finds its feet and the ending lands cleanly.'];
  assert.equal(cutAtProductionHeader(lines, 'Alpha Road').length, lines.length);
  assert.equal(hasProductionHeaderBleed('prose\nBETA STREET    Goto\nmore'), true);
  assert.equal(hasProductionHeaderBleed('plain prose only\nand more prose'), false);
});

test('BRO-9443 review: a month and year inside prose does not hide a foreign caption', () => {
  const { cutAtProductionHeader } = createRequire(import.meta.url)('./tr-pdf-parse.js');
  const lines = ['Alpha Road is a quiet piece and the cast do it justice across the evening.', 'The staging is brisk and the designer keeps the space clear for the story.', 'It earns its slow first act with a sharp second one.', '', 'GAMMA NIGHTS', 'The company revived it in March 2019 at a small room and the lead is fine.'];
  assert.equal(cutAtProductionHeader(lines, 'Alpha Road').filter(l => l.trim()).length, 3);
});

// BRO-9484: TR prints two mastheads in mixed case. Header checks want a caps
// line, so the review above ran on into the next paper's review, and that
// paper's review was never extracted.
for (const [masthead, date, outlet] of [
  ['MAIL on SUNDAY', '31.12.17', 'Mail On Sunday'],
  ['MAILon SUNDAY', '31.12.17', 'Mail On Sunday'],
  ['MAIL on SUNDAY (LONDON)', '31.12.17', 'Mail On Sunday (london)'],
  ['iNEWS.CO.UK', '03 July 2021', 'Inews Co Uk'],
]) {
  test(`BRO-9484: "${masthead}" opens its own review in every mode`, () => {
    const section = ['THE GUARDIAN', '30.12.17', 'Alex Critic', ...ALPHA_1, masthead, date, 'Sam Critic', ...ALPHA_2];
    const want = [['The Guardian', ALPHA_1.join('\n')], [outlet, ALPHA_2.join('\n')]];
    const got = (rs) => rs.map(r => [r.outlet, r.fullText]);
    const prose = ALPHA_2.map((l, i) => (i ? l : `Alpha Road is on stage again, and Alpha Road is: ${l}`));
    const rawSection = [...section.slice(0, -ALPHA_2.length), ...prose];
    const rawWant = [want[0], [outlet, prose.join('\n')]];
    assert.deepEqual(got(parsePdfReviews([`${PAD}Reviews`, 'ALPHA ROAD', ...section].join('\n'), 'Alpha Road')), want);
    assert.deepEqual(got(parseRawPdfReviews(rawSection.join('\n'), 'Alpha Road')), rawWant);
    assert.deepEqual(got(parseDefaultPdfReviews(rawSection.join('\n'), 'Alpha Road')), rawWant);
  });
}

test('BRO-9484: the paper named in prose, or a line that only starts with it, is not a header', () => {
  const lines = [...ALPHA_1, 'MAIL on SUNDAY readers will know the type.', '31.12.17', 'the Mail on Sunday said as much.'];
  const text = [`${PAD}Reviews`, 'ALPHA ROAD', 'THE GUARDIAN', '30.12.17', 'Alex Critic', ...lines].join('\n');
  assert.deepEqual(parsePdfReviews(text, 'Alpha Road').map(r => r.fullText), [lines.join('\n')]);
});

test('BRO-9484: the recovered mastheads file under their own outlets', () => {
  const { normalizeOutlet } = createRequire(import.meta.url)('./review-normalization.js');
  assert.equal(normalizeOutlet('Mail On Sunday'), 'mail-on-sunday');
  assert.equal(normalizeOutlet('Mail On Sunday (london)'), 'mail-on-sunday');
  assert.equal(normalizeOutlet('Inews Co Uk'), 'i-paper');
});

test('BRO-9484: a file rejected for the Mail on Sunday review stuck to its end is lifted on re-extraction', () => {
  const { mergeTheatreRecordIntoExisting } = createRequire(import.meta.url)('./review-text-identity.js');
  const own = [...ALPHA_1, ...ALPHA_2];
  const stored = [...own, 'MAIL on SUNDAY', '31.12.17', 'Sam Critic', ...GAMMA_PROSE, ...GAMMA_PROSE];
  const text = [`${PAD}Reviews`, 'ALPHA ROAD', 'THE GUARDIAN', '30.12.17', 'Alex Critic', ...stored].join('\n');
  const fresh = parsePdfReviews(text, 'Alpha Road').find(r => r.outlet === 'The Guardian').fullText;
  assert.equal(fresh, own.join('\n'));
  const merged = mergeTheatreRecordIntoExisting({ source: 'theatre-record', fullText: stored.join('\n'), criticName: 'Alex Critic',
    rejectedBy: 'ensemble-scoreability-check', rejectionReason: 'wrong_production' }, { fullText: fresh, contentTier: 'complete' });
  assert.equal(merged.rejectedBy, undefined);
  assert.equal(merged.fullText, fresh);
});

test('BRO-9484: an indented masthead is a review header, not the next production\'s title', () => {
  for (const masthead of ['MAIL on SUNDAY', 'THE TIMES']) {
    const text = [`${PAD}Reviews`, 'ALPHA ROAD', 'THE GUARDIAN', '30.12.17', 'Alex Critic', ...ALPHA_1,
      `${PAD}${masthead}`, `${PAD}31.12.17`, 'Sam Critic', ...ALPHA_2].join('\n');
    assert.deepEqual(parsePdfReviews(text, 'Alpha Road').map(r => r.fullText), [ALPHA_1.join('\n'), ALPHA_2.join('\n')]);
  }
});
