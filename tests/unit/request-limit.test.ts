import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequestLimit, callerIp } from '../../src/lib/request-limit';
import { isShowId } from '../../src/lib/show-id-format';

test('one caller is stopped at their limit, everyone together at the total, and both reset', () => {
  const l = createRequestLimit({ perCaller: 2, total: 3, windowMs: 1000 });
  assert.deepEqual([l.allow('a', 0), l.allow('a', 1), l.allow('a', 2)], [true, true, false]);
  assert.deepEqual([l.allow('b', 3), l.allow('c', 4)], [true, false], 'a refused call does not count towards the total');
  assert.equal(l.allow('a', 1000), true);
});

test('callerIp reads the first forwarded address', () => {
  assert.equal(callerIp(new Headers({ 'x-forwarded-for': '1.2.3.4, 5.6.7.8' })), '1.2.3.4');
  assert.equal(callerIp(new Headers()), 'unknown');
});

test('a show id has no path characters', () => {
  assert.equal(isShowId('wicked-2003'), true);
  for (const bad of ['', '../x', 'a/b', 'a.b', '-a', 'A', 'a b', 'a'.repeat(201)]) assert.equal(isShowId(bad), false, bad);
});
