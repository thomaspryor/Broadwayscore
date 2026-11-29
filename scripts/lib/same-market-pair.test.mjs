// BRO-6280: regional records in different cities are different productions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { sameMarketPair } = require('./show-duplicate-detection.js');

test('same market, different city is not a same-market pair (Hamlet RSC vs Chicago Shakespeare)', () => {
  const rsc = { market: 'regional', city: 'stratford-upon-avon-uk' };
  const chi = { market: 'regional', city: 'chicago-il' };
  assert.equal(sameMarketPair(rsc, chi), false);
});
test('same market and same city still pairs', () => {
  assert.equal(sameMarketPair({ market: 'regional', city: 'chicago-il' }, { market: 'regional', city: 'chicago-il' }), true);
});
test('missing city or market keeps the old permissive behaviour', () => {
  assert.equal(sameMarketPair({ market: 'regional' }, { market: 'regional', city: 'chicago-il' }), true);
  assert.equal(sameMarketPair({}, { market: 'broadway' }), true);
  assert.equal(sameMarketPair({ market: 'broadway' }, { market: 'west-end' }), false);
});
import { existsSync } from 'node:fs';
test('the live Hamlet pair is not flagged by the audit', { skip: !existsSync('data/shows.json') }, () => {
  const { execFileSync } = require('node:child_process');
  let out = '';
  try { out = execFileSync('node', ['scripts/audit-duplicate-shows.js', '--strict', '--include-closed'], { encoding: 'utf8' }); } catch (e) { out = String(e.stdout || ''); }
  assert.ok(!/hamlet-royal-shakespeare-regional-2025 <-> hamlet-regional-2025/.test(out));
});
