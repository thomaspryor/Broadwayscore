// Comparison pages linked creators with no page, and London shows linked a venue with no page (split from BRO-9498).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('comparison pages take a creator link from the creative-page lookup, never build one from the name', () => {
  const s = src('src/app/compare/[shows]/page.tsx');
  assert.match(s, /getCreativeLink\(member\.name, member\.role\)/);
  assert.doesNotMatch(s, /`\/\$\{roleSlug\}\//);
});

test('a London show asks the venue page lookup before linking the venue', () => {
  assert.match(src('src/app/show/[slug]/page.tsx'), /londonVenueHidden = londonVenueHasNoPage\(show\)/);
  assert.match(src('src/lib/data-core.ts'), /export function londonVenueHasNoPage/);
});
