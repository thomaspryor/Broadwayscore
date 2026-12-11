import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { preferNamedKeeper, isUnknownSided } = require('./duplicate-keeper.js');

const url = 'https://nyt.com/a';
const named = (o = {}) => ({ file: 'nytimes--jane-doe.json', data: { criticName: 'Jane Doe', url, fullText: 'x'.repeat(2000), assignedScore: 80, ...o } });
const unk = (o = {}) => ({ file: 'nytimes--unknown.json', data: { criticName: 'Unknown', url, fullText: 'y'.repeat(4000), assignedScore: 85, ...o } });

test('named file replaces a longer, higher-ranked Unknown sibling as keeper', () => {
  const out = preferNamedKeeper([unk(), named()]);
  assert.equal(out[0].file, 'nytimes--jane-doe.json');
  assert.equal(out.length, 2);
});
test('order of the rest is kept and a named top stays put', () => {
  assert.equal(preferNamedKeeper([named(), unk()])[0].file, 'nytimes--jane-doe.json');
  const third = { file: 'nytimes--other.json', data: { criticName: 'Other Person', fullText: 'z'.repeat(2000), assignedScore: 70 } };
  assert.deepEqual(preferNamedKeeper([unk(), third, named()]).map((e) => e.file), ['nytimes--other.json', 'nytimes--unknown.json', 'nytimes--jane-doe.json']);
});
test('named stub, flagged, or score-less named file does not displace Unknown', () => {
  assert.equal(preferNamedKeeper([unk(), named({ fullText: 'short' })])[0].file, 'nytimes--unknown.json');
  assert.equal(preferNamedKeeper([unk(), named({ wrongProduction: true })])[0].file, 'nytimes--unknown.json');
  assert.equal(preferNamedKeeper([unk(), named({ assignedScore: null })])[0].file, 'nytimes--unknown.json');
});
test('isUnknownSided', () => {
  assert.ok(isUnknownSided('a--unknown.json', { criticName: 'Jane Doe' }));
  assert.ok(isUnknownSided('a--x.json', { criticName: 'unknown' }));
  assert.ok(!isUnknownSided('a--jane-doe.json', { criticName: 'Jane Doe' }));
});
test('both ranking writers use the shared helper (fails if the wiring is reverted)', () => {
  for (const f of ['../cleanup-dedup-comprehensive.js', '../cleanup-review-sources.js']) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src, /require\('\.\/lib\/duplicate-keeper'\)/, f);
    assert.match(src, /preferNamedKeeper\(/, f);
  }
});

test('a --unknown.json file carrying a real criticName is still displaced by a named sibling', () => {
  const top = unk({ criticName: 'Jane Doe' });
  const out = preferNamedKeeper([top, named({ criticName: 'John Smith' })]);
  assert.equal(out[0].data.criticName, 'John Smith');
});
