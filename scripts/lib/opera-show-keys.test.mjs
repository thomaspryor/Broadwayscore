import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { operaShowKeys, operaShowKeysEnv } = require('./opera-show-keys.js');

test('every opera is listed by id, slug and old id; a play of the same title is not', () => {
  const keys = operaShowKeys([
    { id: 'gianni-schicchi-off-west-end-2027', slug: 'gianni-schicchi-off-west-end', type: 'opera', aliases: ['old-schicchi'] },
    { id: 'macbeth-off-broadway-2026', slug: 'macbeth-off-broadway', type: 'opera' },
    { id: 'macbeth-off-broadway-2012', slug: 'macbeth-off-broadway-2012', type: 'play' },
    { id: 'shared-2020', slug: 'shared', type: 'opera' },
    { id: 'shared-2010', slug: 'shared-2010', type: 'play', aliases: ['shared'] },
  ]);
  assert.deepEqual(keys, ['gianni-schicchi-off-west-end', 'gianni-schicchi-off-west-end-2027', 'macbeth-off-broadway',
    'macbeth-off-broadway-2026', 'old-schicchi', 'shared-2020']);
});

test('a checkout with no shows.json builds without the list, and the build config passes it on', () => {
  assert.equal(operaShowKeysEnv('/nonexistent/shows.json'), '');
  const cfg = fs.readFileSync(new URL('../../next.config.js', import.meta.url), 'utf8');
  assert.match(cfg, /NEXT_PUBLIC_OPERA_SHOW_KEYS: require\('\.\/scripts\/lib\/opera-show-keys'\)\.operaShowKeysEnv\(\)/);
});
