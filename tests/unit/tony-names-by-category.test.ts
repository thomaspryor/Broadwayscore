import test from 'node:test';
import assert from 'node:assert/strict';
import { getTonyNamesByCategory } from '../../src/lib/data-tony-noms';

test('a won Tony category names the winner first and its other nominees as nominees (BRO-10235)', () => {
  const names = getTonyNamesByCategory('hamilton-2015');
  const actor = Object.entries(names).find(([c]) => /^Best .*(Actor|Performance).*Leading|^Best Actor in a Musical/.test(c) && names[c].join().includes('Odom'));
  assert.ok(actor, `no leading actor row in ${Object.keys(names)}`);
  assert.match(actor[1][0], /Odom/);
  assert.match(actor[1].at(-1)!, /^also nominated: .*Miranda/);
});
