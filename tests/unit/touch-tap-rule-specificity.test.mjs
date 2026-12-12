// Touch-only CSS must not beat Tailwind position utilities (owner report 2026-12-11).
// The BRO-9118 tap rule set `position: relative` on brand text links and buttons
// under (pointer: coarse) with a high-specificity selector. Tailwind 3's @layer is
// not a real cascade layer, so it overrode `absolute` on the reviews "more" button
// and dropped it onto its own line on every phone, while desktop checks looked fine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../../src/app/globals.css', import.meta.url), 'utf8');

// Every `@media (pointer: coarse) { ... }` block, with its braces balanced.
function coarseBlocks(src) {
  const out = [];
  const re = /@media\s*\(pointer:\s*coarse\)\s*\{/g;
  let m;
  while ((m = re.exec(src))) {
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < src.length && depth > 0) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') depth--;
      i++;
    }
    out.push(src.slice(m.index + m[0].length, i - 1));
  }
  return out;
}

// Rules (selector + body) directly inside a block.
function rules(block) {
  const out = [];
  const noComments = block.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(noComments))) out.push({ selector: m[1].trim(), body: m[2] });
  return out;
}

test('touch-only rules that set position on an element have zero specificity', () => {
  const offenders = [];
  let seen = 0;
  for (const block of coarseBlocks(css)) {
    for (const { selector, body } of rules(block)) {
      if (!/(^|;)\s*position\s*:/.test(body)) continue;
      // Pseudo-elements (the ::before tap area) are not the element itself.
      const parts = selector.startsWith(':where(') ? [selector] : selector.split(/,(?![^(]*\))/).map((s) => s.trim());
      for (const part of parts) {
        if (/::?before|::?after/.test(part)) continue;
        seen++;
        if (!part.startsWith(':where(')) offenders.push(part.slice(0, 80));
      }
    }
  }
  assert.ok(seen > 0, 'expected the BRO-9118 tap rule to exist; update this test if it moved');
  assert.deepEqual(offenders, [], 'wrap these selectors in :where() so absolute/fixed/sticky utilities still win on phones');
});

test('the reviews "more" toggle is absolutely positioned while collapsed', () => {
  const src = readFileSync(new URL('../../src/components/ReviewsList.tsx', import.meta.url), 'utf8');
  assert.match(src, /data-testid="review-quote-toggle"/);
  assert.match(src, /'absolute right-0 bottom-0 /);
});
