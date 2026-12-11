// Every year the collections page links to as "our own Best of" must have a real page (BRO-9170).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('OWN_BEST_OF_YEARS only names years with a best-of page', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../src/app/collections/[slug]/page.tsx'), 'utf8');
  const m = src.match(/const OWN_BEST_OF_YEARS = \[([^\]]*)\]/);
  assert.ok(m, 'OWN_BEST_OF_YEARS constant not found');
  const years = m[1].split(',').map(s => s.trim()).filter(Boolean);
  assert.ok(years.length > 0);
  for (const y of years) {
    assert.ok(fs.existsSync(path.join(__dirname, `../../src/app/best-of-${y}/page.tsx`)), `no page for best-of-${y}`);
  }
});

test('Best of cutoff date is not hardcoded', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../src/components/best-of/BestOfYear.tsx'), 'utf8');
  assert.doesNotMatch(src, /AS_OF_ISO = '\d{4}-\d{2}-\d{2}'/, 'a fixed cutoff freezes the list; derive it from the build date');
});
