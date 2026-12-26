// BRO-9294: renders the real beyondNycBlock (no copied logic).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beyondNycBlock, BEYOND_NYC_CSS, BEYOND_NYC_BG } from './beyond-nyc-band.mjs';

test('no band when every beyond-NYC section is empty or dropped', () => {
  assert.equal(beyondNycBlock([null, null, undefined]), null);
  assert.equal(beyondNycBlock([]), null);
});

test('renders every fired section, in order, inside one panel', () => {
  const html = beyondNycBlock(['<tr><td>OOT</td></tr>', null, '<tr><td>LON</td></tr>']);
  assert.ok(html.startsWith('<tr>') && html.endsWith('</tr>'));
  assert.match(html, /BEYOND NYC/);
  assert.ok(html.indexOf('OOT') < html.indexOf('LON'));
  assert.equal((html.match(/data-beyond-nyc="1"/g) || []).length, 1);
});

test('light-mode CSS keeps the tint: panel pinned, inner cells transparent, cards untouched', () => {
  assert.match(BEYOND_NYC_CSS, new RegExp(`\\[bgcolor="${BEYOND_NYC_BG}"\\] \\{ background-color: ${BEYOND_NYC_BG} !important`));
  assert.match(BEYOND_NYC_CSS, /td, \[bgcolor="#2a1226"\] table:not\(\[bgcolor\]\) \{ background-color: transparent !important/);
});
