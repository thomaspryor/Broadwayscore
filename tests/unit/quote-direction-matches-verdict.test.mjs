// LIVE-DATA-LANE: requires rebuild-all-reviews.js, which loads data/shows.json and data/critic-registry.json at import.
/** BRO-10473: the rebuild never ships an automated quote that says the opposite of the review's score. */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { quoteContradictsVerdict } = require('../../scripts/lib/quote-direction.js');

const ELF_PAN = 'The sluggish, saccharine-sweet adaptation of the 2003 Will Ferrell movie wasn’t bad enough to qualify as a lump of coal, but it didn’t make you wish for a return ticket in your stocking.';
const ELF_VERDICT = "But there's been a Christmas miracle on Broadway, because the retooled 'Elf' that reopened last night is a startling improvement. Zippier and funnier, the show is now a bona fide treat.";

describe('quoteContradictsVerdict', () => {
  test('flags a pan on a positive review', () => {
    assert.strictEqual(quoteContradictsVerdict(ELF_PAN, 80)?.direction, 'negative-quote-on-positive-review');
    assert.ok(quoteContradictsVerdict('Nevertheless, the second act is disappointing.', 76));
  });

  test('flags unqualified praise of the show on a pan', () => {
    assert.strictEqual(quoteContradictsVerdict('This is a glorious production from start to finish.', 20)?.direction, 'positive-quote-on-negative-review');
  });

  test('leaves the same quotes alone when the score agrees or is mixed', () => {
    assert.strictEqual(quoteContradictsVerdict(ELF_PAN, 35), null);
    assert.strictEqual(quoteContradictsVerdict(ELF_PAN, 60), null);
    assert.strictEqual(quoteContradictsVerdict(ELF_VERDICT, 80), null);
    assert.strictEqual(quoteContradictsVerdict(ELF_PAN, null), null);
  });

  // All shipped quotes that an earlier, looser word list flagged and that are fair for their score.
  const fairOnPositive = [
    'You can never accuse Stephen Sondheim of being boring in his lifetime, and Here We Are is a fitting addition to his legacy.',
    'To sum up, I don’t think you’ll be disappointed if you choose to see the Nixon-as-Regina Foxes.',
    'For the rest of us, a real musical comedy is a cause for celebration; most are either too tuneless to be musicals or too dull to be comedies.',
    'Any lingering thoughts about the show’s bumpy beginnings melt away as soon as Ms. Michele takes the stage, galvanizing a previously lackluster production into radiant life.',
    'It’s easy to forgive the clunky visuals and just let the score of Les Misérables take over.',
    'Ravishing of voice and Olympian of stature, she’s an overwhelming presence in an underwhelming show.',
    'Even with its occasional sluggish moments, the play has a fearful universality that lingers in the mind.',
    'David Yazbek’s score begins in languor, then deepens, cradling songs of desire and disappointment.',
    'This is the show to lift you out of your dreary pandemic blues.',
    'After the misfires of previous productions, someone finally gets this play right.',
    'Where the 2006 revival was lifeless, this production crackles.',
    'This new edition transforms a lackluster revival with an alchemy all its own.',
    'The play is too vital to ever be dull.',
    'This production refuses to be boring.',
    'Gone is the dreary staging.',
    'A dynamic new musical, turning a mediocre cheerleader movie into something that bristles with talent.',
  ];
  const fairOnNegative = [
    'This Streetcar is mostly an exquisite snooze.',
    'A brilliant play gets a dismal production here.',
    'Somewhere inside this mess is a brilliant play.',
    'Anyone expecting a brilliant production will be disappointed.',
    'The entire production has spectacularly misfired.',
    'Mamet’s masterpiece returns to Broadway with famous actors and self-defeating ambition.',
    'On this showing, it is so far from a masterpiece that it is best left as a curiosity.',
    'It’s my least favourite masterpiece.',
    'Visually it is delightful, both in its costumes and vivid puppets.',
  ];
  test('does not flag mixed, negated or descriptive quotes', () => {
    for (const q of fairOnPositive) assert.strictEqual(quoteContradictsVerdict(q, 82), null, q);
    for (const q of fairOnNegative) assert.strictEqual(quoteContradictsVerdict(q, 35), null, q);
  });
});

describe('rebuild quote selection', () => {
  const { selectBestExcerpt, finalizePullQuote } = require('../../scripts/rebuild-all-reviews.js');
  const elf = { showId: 'elf-2012', outletId: 'nypost', bwwExcerpt: ELF_PAN, showScoreExcerpt: ELF_VERDICT, llmScore: { score: 80 } };

  test('the next source replaces a contradicting quote', () => {
    assert.strictEqual(selectBestExcerpt({ ...elf, showScoreExcerpt: ELF_PAN, bwwExcerpt: ELF_VERDICT }, 'Elf'), ELF_VERDICT);
  });

  test('the quote is dropped when nothing else is on hand, including a deferred copy', () => {
    assert.strictEqual(selectBestExcerpt({ showId: 'elf-2012', bwwExcerpt: ELF_PAN, llmScore: { score: 80 } }, 'Elf'), null);
  });

  test('the shipped score decides, not only the model score', () => {
    const data = { showId: 'elf-2012', bwwExcerpt: ELF_PAN, llmScore: { score: 80 } };
    assert.ok(finalizePullQuote({ ...data }, 'Elf', 'closed', { score: 35 }));
    assert.strictEqual(finalizePullQuote({ ...data }, 'Elf', 'closed', { score: 80 }), null);
  });

  test('a hand-set pullQuote is kept', () => {
    assert.strictEqual(selectBestExcerpt({ ...elf, pullQuote: ELF_PAN }, 'Elf'), ELF_PAN);
  });
});
