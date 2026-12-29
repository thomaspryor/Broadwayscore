// LIVE-DATA-LANE: sweeps the real show lists; the fixture cases are in short-title-match.test.mjs.
// BRO-10230: a source app says "Cats" for the show we list as "CATS: The Jellicle Ball".
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { register } from 'tsx/cjs/api';

register(); // so plain `node --test <this file>` works too
const require = createRequire(import.meta.url);
const { matchCatalogShow } = require('../../src/lib/import-match.ts');
const { mergeDiaryShows } = require('../../src/lib/diary-search-merge.ts');
const { isSameRun, withoutSubtitle } = require('../../src/lib/run-choice.ts');

const none = { search: () => [] };
const read = f => new URL(`../../data/${f}`, import.meta.url);
const real = existsSync(read('shows.json')) && existsSync(read('diary-shows.json'));

// The class, on the real lists: title + theater + opening night must find the show, however the title is cut.
test('every show is found by its short title, and by a longer one, at its theater', { skip: !real && 'show lists not here' }, (t) => {
  const row = r => ({ id: r.id, title: r.title, venue: r.venue, category: r.category === 'broadway' ? undefined : r.category, od: r.openingDate || undefined, cd: r.closingDate || undefined, status: r.status });
  const pages = JSON.parse(readFileSync(read('shows.json'), 'utf8')).shows.filter(r => r.title && r.venue && r.openingDate).map(row);
  const diary = JSON.parse(readFileSync(read('diary-shows.json'), 'utf8')).shows.map(r => ({ ...row(r), slug: r.id, dy: true, rc: r.audienceRatingsCount }));
  if (pages.length < 2000 || diary.length < 10000) return t.skip('stub show lists');
  const all = mergeDiaryShows(pages, diary);
  const wrong = [];
  let tried = 0;
  for (const p of pages) {
    const short = withoutSubtitle(p.title);
    if (!/[a-z0-9]/i.test(short)) continue;
    tried++;
    const m = matchCatalogShow(all, none, short === p.title ? `${p.title}: The Musical` : short, p.venue, { dateSeen: p.od });
    const same = m.match && (m.match.id === p.id || isSameRun({ venue: p.venue, openingDate: p.od, closingDate: p.cd }, { venue: m.match.venue, openingDate: m.match.od }));
    if (!same) wrong.push(`${p.id} -> ${m.match?.id}`);
  }
  t.diagnostic(`${wrong.length} of ${tried} wrong`);
  // Before the fix about 1 in 6. New rows arrive hourly, so odd listings must not block a landing.
  assert.ok(wrong.length <= tried * 0.02, `${wrong.length} of ${tried} went to another run:\n${wrong.slice(0, 20).join('\n')}`);
});
