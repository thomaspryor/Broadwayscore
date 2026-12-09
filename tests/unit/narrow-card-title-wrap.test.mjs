// BRO-7049 cousin: fixed-width poster cards (w-28 = 112px on phones) clipped a
// single long word ("Götterdämmerung") because nothing let it wrap. Every
// narrow-card title must keep break-words so a too-long word wraps instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const FILES = [
  'src/components/show-cards/MiniShowCard.tsx',
  'src/components/RelatedShows.tsx',
  'src/components/FeaturedRowServer.tsx',
  'src/components/show-cards/ShowListCard.tsx',
];

for (const f of FILES) {
  test(`${f}: line-clamped title h3 wraps long words`, () => {
    const src = readFileSync(f, 'utf8');
    const titles = [...src.matchAll(/<h3 className="([^"]*line-clamp-[0-9][^"]*)"/g)].map(m => m[1]);
    assert.ok(titles.length > 0, `no line-clamped h3 found in ${f}`);
    for (const cls of titles) assert.match(cls, /\bbreak-words\b/, `${f}: "${cls}" lacks break-words`);
  });
}
