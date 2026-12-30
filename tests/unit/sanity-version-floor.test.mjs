// BRO-10137: sanity >= 6.28 calls `React.captureOwnerStack?.()`, which the
// production React build does not export. Webpack turns that into a failed build
// unless next.config.js relaxes export checking for sanity's own files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '../..');
const lock = require('../../package-lock.json');

const FLOORS = { sanity: '6.28.2', '@sanity/vision': '6.28.2', groq: '6.28.2', 'next-sanity': '13.6.1' };
const atLeast = (v, floor) => v.localeCompare(floor, 'en', { numeric: true }) >= 0;

test('the sanity packages stay at or above the upgraded versions', () => {
  for (const [name, floor] of Object.entries(FLOORS)) {
    const v = lock.packages[`node_modules/${name}`]?.version;
    assert.ok(v && atLeast(v, floor), `${name} is ${v}, expected >= ${floor}`);
  }
});

test('webpack only warns on a missing React export inside sanity, not in our code', () => {
  const { sanityExportsRule } = require('../../scripts/lib/sanity-webpack-rule');
  assert.equal(sanityExportsRule.parser.importExportsPresence, 'warn');
  assert.ok(sanityExportsRule.test.test(path.join(root, 'node_modules', 'sanity', 'lib', 'index.js')));
  assert.ok(!sanityExportsRule.test.test(path.join(root, 'src', 'app', 'page.tsx')), 'our own code stays strict');
  // next.config.js is read as text: loading it would read live data files.
  const config = fs.readFileSync(path.join(root, 'next.config.js'), 'utf8');
  assert.match(config, /config\.module\.rules\.push\(require\('\.\/scripts\/lib\/sanity-webpack-rule'\)\.sanityExportsRule\);/);
});
