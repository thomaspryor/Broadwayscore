/**
 * BRO-9116: the app's shared shard bucket (people + critics). Vectors are
 * shared with the app's bucket test, so both sides pick the same file.
 * Pure: no data files needed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mobileBucket, MOBILE_BUCKETS } from '../../src/lib/mobile-bucket';

test('mobileBucket: FNV-1a vectors shared with the app', () => {
  assert.equal(MOBILE_BUCKETS, 1024);
  assert.equal(mobileBucket(''), '1c5');
  assert.equal(mobileBucket('ben-platt'), '200');
  assert.equal(mobileBucket('steven-levenson'), '001');
  for (const s of ['jonathan-groff', 'a', 'éclair-name', 'chris-jones']) assert.match(mobileBucket(s), /^[0-9a-f]{3}$/);
});

test('mobileBucket: critic slug vectors (critic pages)', () => {
  assert.equal(mobileBucket('chris-jones'), '03e');
  assert.equal(mobileBucket('ben-brantley'), '048');
});
