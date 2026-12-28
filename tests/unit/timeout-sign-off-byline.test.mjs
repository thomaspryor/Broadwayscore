// Older Time Out New York reviews carry no "Written by" credit; the critic signs the last sentence (BRO-9779).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { extractBylineFromText } = require('../../scripts/lib/byline-from-text.js');
const read = (t) => (extractBylineFromText('timeout', t) || {}).name || null;

test('reads the closing sign-off at the end of the text or of its paragraph', () => {
  assert.equal(read('He can be his own worst enemy.—Adam Feldman'), 'Adam Feldman');
  assert.equal(read('I wish visiting hours had been longer. —David Cote\n\nBy use of this code snippet, I agree.'), 'David Cote');
  assert.equal(read('The Greeks would be proud.—David Cote\n\nCort Theatre (see Broadway).'), 'David Cote');
  assert.equal(read('A game cast says “enough.”—Adam Feldman'), 'Adam Feldman');
});

test('dash asides, venues and mid-paragraph names are not a sign-off', () => {
  assert.equal(read('The star—Nathan Lane—is a joy to watch.'), null);
  assert.equal(read('It ends well.—Nathan Lane bows and the crowd stands.'), null);
  assert.equal(read('It ends well.—Cort Theatre'), null);
  assert.equal(read('A play by its author—David Mamet\n\nRuns 90 minutes.'), null);
});

test('a reader comment or a pull quote source is not the critic', () => {
  assert.equal(read('A fine show.\n\nLoved it!—John Smith\nLoved it again.—Mary Jones'), null);
  assert.equal(read('He called it "the best show of the year."\n—Ben Brantley\nBody.'), null);
  assert.equal(read('Loved it!—John Smith\nIt works.—David Cote'), 'David Cote');
});

test('the printed "Written by" credit still wins', () => {
  assert.equal(read('Buy ticketWritten by Adam FeldmanTheater and Dance Editor, Time Out USA\nIt is fine.—David Cote'), 'Adam Feldman');
});
