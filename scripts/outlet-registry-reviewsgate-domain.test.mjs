// LIVE-DATA-LANE: asserts the live outlet registry keeps reviewsgate on .co.uk (BRO-8610; .com is an unrelated site)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('reviewsgate registry domain is reviewsgate.co.uk', () => {
  const reg = JSON.parse(fs.readFileSync(new URL('../data/outlet-registry.json', import.meta.url), 'utf8'));
  const rg = (reg.outlets || reg).reviewsgate;
  assert.equal(rg.domain, 'reviewsgate.co.uk');
});
