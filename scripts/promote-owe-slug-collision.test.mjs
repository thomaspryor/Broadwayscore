// BRO-8432 class guard: the OWE promoter minted a slug-only clash (id differs by year,
// slug does not), validate-data refused it, and the workflow failed every run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { slugCollision } = require('./lib/slug-collision.js');

test('same slug under a different id is a collision', () => {
  const pool = [{ id: 'jack-and-the-beanstalk-off-west-end-2026', slug: 'jack-and-the-beanstalk-off-west-end' }];
  const entry = { id: 'jack-and-the-beanstalk-off-west-end-2027', slug: 'jack-and-the-beanstalk-off-west-end' };
  assert.equal(slugCollision(pool, entry).id, 'jack-and-the-beanstalk-off-west-end-2026');
});
test('distinct slug, or the same row, is not a collision', () => {
  const pool = [{ id: 'a-2026', slug: 'a' }];
  assert.equal(slugCollision(pool, { id: 'b-2026', slug: 'b' }), null);
  assert.equal(slugCollision(pool, { id: 'a-2026', slug: 'a' }), null);
  assert.equal(slugCollision(pool, { id: 'x', slug: '' }), null);
});

import fs from 'node:fs';
test('every year-less-slug promoter wires the shared slug fallback (BRO-8432 class guard)', () => {
  for (const f of ['promote-owe-venue-candidates.js', 'promote-we-aggregator-candidates.js']) {
    const src = fs.readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
    assert.match(src, /slugCollision\([^)]*\)[^\n]*entry\.slug = entry\.id/, f);
  }
});
