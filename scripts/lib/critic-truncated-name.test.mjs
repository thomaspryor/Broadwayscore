// LIVE-DATA-LANE: asserts on the committed reviews.json corpus, so it runs in check-corpus-drift.yml, not the blocking batch
// BRO-9575: a critic credited by a truncated name ("Brian Scott" for "Brian Scott Lipton", 10 Cititour/Theater Life
// rows) split one critic into two profiles. Class guard: no critic name in reviews.json may be a leading-token
// prefix of a far more common name at the same outlet unless critic-name-fixes.json maps it to the full name.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { displayCriticName } = require('./critic-display-name.js');
const byline = require('./byline-extraction.js');

test('the Cititour printed byline keeps all three name tokens', () => {
  const html = '<p>Great show.<br />\n <em style="text-transform:uppercase">By Brian Scott Lipton</em><br />\n</p><p><br><strong>Visit the Site</strong>';
  assert.equal(byline.extractByline(html, { outletId: 'cititour', text: 'Great show. By Brian Scott Lipton Visit the Site' }), 'Brian Scott Lipton');
});

test('known truncated credits display as the full name', () => {
  assert.equal(displayCriticName('Brian Scott', 'cititour'), 'Brian Scott Lipton');
  assert.equal(displayCriticName('Carole Di', 'theater-pizzazz'), 'Carole Di Tosti');
  assert.equal(displayCriticName('Kevin T.', 'metrmag'), 'Kevin T. Baldwin');
});

test('no truncated critic name is left unmapped in reviews.json', (t) => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'reviews.json');
  if (!fs.existsSync(file)) return t.skip('no data/reviews.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rows = Array.isArray(raw) ? raw : raw.reviews;
  const counts = new Map();
  for (const r of rows) {
    if (!r.criticName || !r.outletId) continue;
    const m = counts.get(r.outletId) || new Map();
    m.set(r.criticName, (m.get(r.criticName) || 0) + 1);
    counts.set(r.outletId, m);
  }
  const bad = [];
  for (const [outlet, m] of counts) {
    for (const [short, n] of m) {
      const ts = short.split(/\s+/);
      if (ts.length < 2) continue;
      for (const [long, nl] of m) {
        const tl = long.split(/\s+/);
        if (tl.length <= ts.length || !ts.every((x, i) => x === tl[i]) || nl < 2 * n) continue;
        // a co-byline ("A and B") is a different credit, not a truncation
        if (/(?:\band\b|&)/i.test(long.slice(short.length))) continue;
        if (displayCriticName(short, outlet) !== long) bad.push(`${outlet}: "${short}" (${n}) vs "${long}" (${nl})`);
      }
    }
  }
  assert.deepEqual(bad, [], 'map each truncated name in scripts/lib/critic-name-fixes.json');
});
