// BRO-8605: Morning Star prints the critic in capitals in the standfirst and in
// title case in the author box; the extractor needs both to agree. Fixtures are
// the page heads of real stored reviews.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { extractMorningStarByline, extractBylineFromText } = require('./byline-from-text.js');

const cases = [
  ['Theatre Review / 13 November 2026 The Silence and the Noise: tender love for tough lives SIMON PARSONS applauds a hard-hitting insight into the unforgiving lives of too many youngsters OUTSTANDING: Joe Doland and Deborah Olat as Daize and Ben [Pic: Alex Brenner] Simon Parsons Recent Theatre Review / 1 December 2026', 'Simon Parsons'],
  ['Theatre Review / 25 September 2026 Sting and the dockers PETER MASON is impressed by the political charge of Sting’s musical tale of shipyard closure SAVING UTOPIA: The ensemble of The Last Ship [Pic: Nienke de Groot] Peter Mason Recent Book Review / 25 September 2026', 'Peter Mason'],
  ['Theatre Review / 9 October 2026 King Lear misses the target If you want to re-stage Shakespeare’s timeless dramas, make them relevant to our age, suggests PAUL FOLEY Jonathan Slinger as Gloucester and David Threlfall as King Lear [Pic: Helen Murray] Paul Foley Recent Theatre Review / 1 October 2026', 'Paul Foley'],
  ['Theatre Review / 16 November 2026 Act of God: nearly, but not yet a play MAYER WAKEFIELD finds much to admire in Jacob O’Connor’s promising, if unrefined, two-hander Mayer Wakefield Recent London Jazz Festival 2026 / 18 November 2026', 'Mayer Wakefield'],
  ['Theatre Review / 20 September 2019 Faith, Hope and Charity National Theatre London Understated yet devastating account of life on the margins in the age of austerity In tune with the times: Faith, Hope and Charity [Sarah Lee] Ruby Fischer Recent Film of the Week', 'Ruby Fischer'],
];

for (const [text, want] of cases) {
  test(`Morning Star byline: ${want}`, () => {
    assert.deepEqual(extractMorningStarByline(text), { name: want, known: true });
    assert.equal(extractBylineFromText('the-morning-star', text).name, want);
  });
}

test('capitalised title or caption without a matching author box is not a critic', () => {
  assert.equal(extractMorningStarByline('AS YOU LIKE IT is Shakespeare’s pastoral fairy tale, here turned into a triumphant pantomime. Daniel Evans’ new production'), null);
  assert.equal(extractMorningStarByline('SAVING UTOPIA: The ensemble [Pic: X] Recent Book Review'), null);
  assert.equal(extractMorningStarByline(''), null);
  // conflicting capitals byline vs author box: no guess (Codex ship-check)
  assert.equal(extractMorningStarByline('Theatre Review / 1 Dec 2026 X: y SIMON PARSONS applauds a play [Pic: Alex Brenner] Peter Mason Recent Theatre Review'), null);
});
