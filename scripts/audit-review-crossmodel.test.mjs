// BRO-6018: the completeness report must let a recovered miss count as present,
// and must tier rows with today's host matcher, not the hint stored at audit time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { rematchRows, tierFor } = require('./audit-review-crossmodel.js');

const reg = {
  telegraph: { domain: 'telegraph.co.uk', tier: 1 },
  whatsgoodtodo: { domain: 'whatsgoodtodo.com', tier: 3 },
  timeout: { domain: 'timeout.com', tier: 1 },
};

test('a stored miss that reviews.json now holds is marked present (recovered)', () => {
  const rows = [{ id: 'show-a', found: [{ outlet: 'Time Out', url: 'https://www.timeout.com/london/theatre/a-review', inOurs: false, tierHint: 1 }] }];
  const rv = new Map([['show-a', [{ outlet: 'Time Out London', url: 'https://www.timeout.com/london/theatre/a-review' }]]]);
  rematchRows(rows, rv, reg);
  assert.equal(rows[0].found[0].inOurs, true);
  assert.equal(rows[0].found[0].recovered, true);
});

test('a stored present row the reviews no longer hold still flips to missing', () => {
  const rows = [{ id: 'show-b', found: [{ outlet: 'Time Out', url: 'https://www.timeout.com/x', inOurs: true }] }];
  rematchRows(rows, new Map(), reg);
  assert.equal(rows[0].found[0].inOurs, false);
  assert.equal(rows[0].found[0].rematched, true);
});

test('a small .co.uk blog stored with a tier-1 hint is re-tiered from the registry', () => {
  const rows = [{ id: 'show-c', found: [{ outlet: 'whynow', url: 'https://whynow.co.uk/read/x', inOurs: false, tierHint: 1 }] }];
  rematchRows(rows, new Map(), reg);
  assert.equal(rows[0].found[0].tierHint, null);
  assert.equal(tierFor('https://www.telegraph.co.uk/theatre/x', reg), 1);
  assert.equal(tierFor('https://www.theosthinktank.co.uk/comment/x', reg), null);
});

test('shared blog platforms are not one site; duplicate registry domains do not depend on order', () => {
  const reg = { 'sunday-telegraph': { domain: 'telegraph.co.uk', tier: 3 }, telegraph: { domain: 'telegraph.co.uk', tier: 1 }, 'some-blog': { domain: 'aaa.blogspot.com', tier: 3 } };
  assert.equal(tierFor('https://www.telegraph.co.uk/x', reg), 1);
  assert.equal(tierFor('https://www.telegraph.co.uk/x', reg, 'Sunday Telegraph'), 3);
  assert.equal(tierFor('https://bbb.blogspot.com/x', reg), null);
  const rows = [{ id: 's', found: [{ url: 'https://bbb.blogspot.com/r', outlet: 'Bee Blog', inOurs: false, rematched: true }] }];
  rematchRows(rows, new Map([['s', [{ url: 'https://aaa.blogspot.com/r', outlet: 'Aaa Reviews' }]]]), null);
  assert.equal(rows[0].found[0].inOurs, false, 'another blogspot blog does not recover the miss');
  const rows2 = [{ id: 's', found: [{ url: 'https://bbb.blogspot.com/r', outlet: 'Bee Blog', inOurs: false, rematched: true }] }];
  rematchRows(rows2, new Map([['s', [{ url: 'https://bbb.blogspot.com/other', outlet: 'Bee Blog' }]]]), null);
  assert.equal(rows2[0].found[0].inOurs, true);
  assert.equal(rows2[0].found[0].rematched, undefined, 'stale rematched flag cleared on recovery');
});
