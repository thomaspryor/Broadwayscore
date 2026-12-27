import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { selectFastTests, universeFor } = require('./land-fast-tests.js');
const { TEXT_SELECTOR_SOURCES } = require('./text-selector-version.js');
const pinTest = 'tests/unit/rescore-flagging.test.mjs';
const universe = universeFor(process.cwd());
function select(changed, options = {}) {
  return selectFastTests({ changed, universe, readText: f => fs.readFileSync(f, 'utf8'), invariants: [], ...options }).files;
}

test('each real selector source selects its hash pin test even on wide diffs', () => {
  for (const source of TEXT_SELECTOR_SOURCES) {
    const changed = `scripts/lib/${source}`;
    for (const files of [[changed], [changed, ...Array.from({ length: 301 }, (_, i) => `unrelated/${i}.js`)]]) {
      const pin = select(files, { maxStrong: 0, maxTargeted: 0 }).find(x => x.file === pinTest);
      assert.equal(pin?.gate, 'unit-tests-node', changed);
    }
  }
});

test('unrelated sources do not select the pin test', () => {
  for (const file of ['scripts/lib/text-cleaning.js', 'scripts/lib/trailer-signatures.js.bak', 'src/example.ts']) {
    assert.equal(select([file], { maxStrong: 0, maxTargeted: 0 }).some(x => x.file === pinTest), false, file);
  }
});
