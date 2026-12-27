// BRO-9027: flatSectionReport (read-only diagnostic of the flat column path). Synthetic text, no data files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { flatSectionReport } = require('../../scripts/lib/column-section-extract.js');

test('empty input gives no sections and does not throw', () => {
  const r = flatSectionReport('', 'Hadestown');
  assert.equal(r.footers, 0);
  assert.deepEqual(r.sections, []);
});

test('splits on footers and reports each section owner window', () => {
  const text = 'Giant Show is vivid. Giant Show lands. About 2 hours. giantshow.com/x Then Big Musical opens. Big Musical sings. About 1 hour 30 minutes. bigmusical.org/y';
  const r = flatSectionReport(text, 'Big Musical', { knownTitles: ['Giant Show'] });
  assert.equal(r.footers, 2);
  assert.equal(r.sections.length, 2);
  assert.ok(r.sections[0].window.some((w) => w.startsWith('giant show@')));
  assert.ok(r.sections[1].window.some((w) => w.startsWith('big musical@')));
});

test('a one-word target title has no matchable variant (the BRO-9027 Proof case)', () => {
  const r = flatSectionReport('Proof opens. Proof sings. About 2 hours. x.com/a', 'Proof');
  assert.deepEqual(r.targetVariants, []);
});
