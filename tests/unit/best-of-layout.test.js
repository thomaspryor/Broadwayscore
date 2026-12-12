// Owner feedback 2026-12-11 on /best-of-2026: guards the layout fixes so they cannot quietly come back.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../../src/components/best-of/BestOfYear.tsx'), 'utf8');

test('nav pills center their text vertically', () => {
  const pill = src.match(/const pill = '([^']+)'/);
  assert.ok(pill, 'pill class constant exists');
  for (const cls of ['inline-flex', 'items-center', 'leading-none', 'h-8', 'px-2', 'min-[380px]:px-3']) assert.ok(pill[1].split(/\s+/).includes(cls), `pill has ${cls}`);
});

test('no generated editorial line about shows on all lists', () => {
  assert.ok(!/all three lists/.test(src), 'editorial "all three lists" line removed');
});

test('eligibility fine print sits below the lists, not in the header', () => {
  const lastList = src.lastIndexOf('<ListSection id=');
  const footer = src.indexOf('<footer');
  const asOfUse = src.indexOf('{AS_OF}');
  assert.ok(lastList > 0 && footer > lastList, 'footer follows the lists');
  assert.ok(asOfUse > footer, 'the cutoff date is first shown in the footer');
});

test('critics cards do not repeat the badge score as text', () => {
  assert.ok(!/Critic Score \$\{/.test(src), 'no "Critic Score N" text');
  assert.ok(/if \(mode === 'critics'\) return null;/.test(src), 'rankedBy returns nothing for critics cards');
  // Audience tiles show only a letter grade, so their number stays (several shows share A+).
  assert.ok(/Audience score \$\{/.test(src), 'audience cards keep the number behind the grade');
});
