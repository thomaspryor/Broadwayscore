import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { resolveBwwRoundupUrlShowId } = require('./reverse-discovery');

const item = { source: 'bww-roundup', market: 'nyc', title: 'Grace McLean Stars in PENELOPE at Classic Stage Company', url: 'https://example.com/roundup' };
const show = { id: 'penelope', category: 'off-broadway', status: 'open', bwwRoundupUrl: item.url };

test('a unique active BWW roundup URL identifies the existing production', () => {
  assert.equal(resolveBwwRoundupUrlShowId(item, [show]), 'penelope');
  assert.equal(resolveBwwRoundupUrlShowId({ ...item, url: 'https://example.com/other' }, [show]), null);
  assert.equal(resolveBwwRoundupUrlShowId({ ...item, source: 'wet-roundup' }, [show]), null);
  assert.equal(resolveBwwRoundupUrlShowId(item, [{ ...show, status: 'closed' }]), null);
  assert.equal(resolveBwwRoundupUrlShowId(item, [show, { ...show, id: 'other' }]), null);
});
