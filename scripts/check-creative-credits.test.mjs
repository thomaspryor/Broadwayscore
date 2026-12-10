import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { checkCredits, normName } = require('./check-creative-credits.js');

const violetCopy = { creativeTeam: [{ name: 'Alex Timbers', role: 'Director' }, { name: 'Jeanine Tesori', role: 'Composer' }, { name: 'Brian Crawley', role: 'Book Writer' }] };
const fixed = { creativeTeam: [{ name: 'Alex Timbers', role: 'Director' }, { name: 'Warren Leight', role: 'Book' }, { name: 'Isaac Oliver', role: 'Book' }] };

test('normName maps hyphens to spaces and lowercases', () => {
  assert.equal(normName('Jeanine-Tesori'), 'jeanine tesori');
});

test('fails while a wrong writer is still credited (BRO-9119)', () => {
  const r = checkCredits(violetCopy, { absent: ['jeanine-tesori', 'brian-crawley'], present: ['warren-leight'] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, ['still credited: jeanine tesori', 'still credited: brian crawley', 'not credited: warren leight']);
});

test('passes once the verified team replaces it', () => {
  assert.equal(checkCredits(fixed, { absent: ['jeanine-tesori', 'brian-crawley'], present: ['warren-leight', 'isaac-oliver'] }).ok, true);
});

test('a show with no creativeTeam fails a --present check', () => {
  assert.equal(checkCredits({}, { present: ['alex-timbers'] }).ok, false);
});
