// BRO-10182: shows filed under the wrong label. Rules: scripts/lib/show-type-settlement.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const T = require('../../scripts/lib/show-type-settlement.js');
const show = { id: 'martin-guerre-west-end-2026', category: 'west-end', type: 'play', status: 'closed', openingDate: '2026-07-01', synopsis: 'x'.repeat(80) };

test('a recent play or musical with a synopsis is read once; Broadway, tagged and corrected shows are left alone', () => {
  assert.equal(T.isTypeCandidate(show), true);
  for (const change of [{ category: 'broadway' }, { genre: 'dance' }, { typeCheck: { at: '2026-12-29' } }, { humanCorrectedType: true }, { synopsis: 'short' }, { openingDate: '2012-01-01' }, { type: 'opera' }]) {
    assert.equal(T.isTypeCandidate({ ...show, ...change }), false, JSON.stringify(change));
  }
  assert.equal(T.isTypeCandidate({ ...show, openingDate: '2012-01-01', status: 'open' }), true);
});

test('only a unanimous answer from two or more models counts', () => {
  assert.equal(T.unanimous(['musical', 'musical', null]), 'musical');
  assert.equal(T.unanimous(['musical', 'play']), null);
  assert.equal(T.unanimous(['musical', null]), null);
});

test('a musical only ever becomes a play: The Who\'s Tommy is no opera, Illinoise no dance show', () => {
  assert.equal(T.isMove('musical', 'opera'), false);
  assert.equal(T.isMove('musical', 'dance'), false);
  assert.equal(T.isMove('musical', 'play'), true);
  assert.equal(T.isMove('play', 'musical'), true);
  assert.equal(T.isMove('play', 'unsure'), false);
  assert.equal(T.isMove('play', 'play'), false);
  assert.equal(T.isMove('play', null), false);
});

test('a stand-up set is a comedy genre in London and an event in New York', () => {
  assert.deepEqual(T.fieldsFor(show, 'standup'), { genre: 'comedy' });
  assert.deepEqual(T.fieldsFor({ ...show, category: 'off-broadway' }, 'standup'), { type: 'special' });
  assert.deepEqual(T.fieldsFor({ ...show, category: 'off-west-end' }, 'event'), { type: 'special' });
  assert.deepEqual(T.fieldsFor(show, 'musical'), { type: 'musical' });
});

test('every kind it writes is one the site can label', () => {
  const { KNOWN_SHOW_TYPES } = require('../../scripts/lib/show-format.js');
  const { NON_THEATRICAL_GENRES } = require('../../scripts/lib/genre-classification.js');
  for (const category of ['off-broadway', 'west-end', 'off-west-end']) {
    for (const kind of ['play', 'musical', 'opera', 'dance', 'standup', 'magic', 'concert', 'event']) {
      const f = T.fieldsFor({ ...show, category }, kind);
      assert.ok(f.genre ? NON_THEATRICAL_GENRES.includes(f.genre) : KNOWN_SHOW_TYPES.includes(f.type), `${category} ${kind}`);
    }
  }
});

test('replies: unknown kinds are dropped, prose is not an answer', () => {
  assert.deepEqual(T.parseTextReply('Sure: {"0":"play","1":"banana"}'), { 0: 'play' });
  assert.equal(T.parseTextReply('no idea'), null);
  assert.deepEqual(T.parseWebReply('{"kind":"musical","source":"https://x.org"}'), { kind: 'musical', source: 'https://x.org' });
  assert.equal(T.parseWebReply('{"kind":"variety"}'), null);
});
