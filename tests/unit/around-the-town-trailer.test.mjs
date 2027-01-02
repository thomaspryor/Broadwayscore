import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { stripOutletTrailer } = require('../../scripts/lib/trailer-signatures');

const body = 'A long review of the production and its performers. '.repeat(20).trim();
const tail = ' Post navigation Previous "Fact" reviewed by Julia W. Rath Next "Go Dog Go" Leave a Reply More Stories "Omar" reviewed by Jacob Davis';

test('BRO-10380: Around the Town previous/next headlines and comment form are cut', () => {
  assert.equal(stripOutletTrailer(body + tail, 'around-the-town-chicago'), body);
});

test('prose mentioning post navigation, short bodies and other outlets are left alone', () => {
  const prose = `${body} The Post navigation scene is a highlight. ${body}`;
  assert.equal(stripOutletTrailer(prose, 'around-the-town-chicago'), prose);
  assert.equal(stripOutletTrailer(`Short.${tail}`, 'around-the-town-chicago'), `Short.${tail}`);
  assert.equal(stripOutletTrailer(body + tail, 'chicagotheaterandarts'), body + tail);
});

test('BRO-10380: the save path cuts it too, not only a direct stripper call', () => {
  const { storedTextForm } = require('../../scripts/lib/stored-text-form');
  const out = storedTextForm(body + tail, { outletId: 'around-the-town-chicago' }).text;
  assert.doesNotMatch(out, /Post navigation|More Stories/);
  assert.match(out, /its performers\.$/);
  for (const f of ['collect-review-texts.js', 'ingest-review-from-url.js', 'lib/discovery-prefetch.js', 'lib/gap-acceptance.js', 'lib/stored-text-form.js']) {
    assert.match(readFileSync(new URL(`../../scripts/${f}`, import.meta.url), 'utf8'), /saveStripOutletId\(/, f);
  }
});
