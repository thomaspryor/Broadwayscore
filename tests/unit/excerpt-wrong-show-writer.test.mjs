// BRO-10053: a westendtheatre.com round-up about The Producers put its quotes on
// Les Miserables (West End 2021) review files. The writers were guarded under
// BRO-3564; this pins the guard on that case and on the known code paths that
// take quotes from a round-up page (gather-reviews copies them into other excerpt
// fields, the other two write westEndTheatreExcerpt). Quotes here are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { roundupExcerptsAboutShow } = require(path.join(root, 'scripts/lib/aggregator-page-show-guard.js'));

const show = { id: 'les-miserables-west-end-2021', title: 'Les Misérables' };
const producersRows = [
  'Mel Brooks delivers a riot of bad taste, and this revival of The Producers never lets up for a second.',
  'The Producers is still gleefully offensive, with dancing stormtroopers and a chorus line of grannies.',
  'A five star night at the Menier: the con artists plotting a flop have rarely been funnier than this.',
  'Springtime has arrived early. The comedy is sharp, the songs are loud and the cast is on top form.',
].map(excerpt => ({ excerpt: `${excerpt} The company throws itself at every gag, the designs keep topping each other, and the second half builds to a finale that had the whole house cheering long after the curtain came down.` }));

test('a Producers round-up filed under Les Miserables is rejected', () => {
  const check = roundupExcerptsAboutShow(producersRows, show, { pageTitle: 'The Producers reviews round-up' });
  assert.equal(check.judged, true);
  assert.equal(check.ok, false);
});

test('the show\'s own round-up is accepted', () => {
  const rows = [...producersRows, { excerpt: 'Les Misérables returns to the Sondheim in thrilling voice.' }];
  assert.equal(roundupExcerptsAboutShow(rows, show, { pageTitle: 'Les Miserables reviews round-up' }).ok, true);
});

// Writers that take excerpts straight from a westendtheatre.com round-up page.
const PAGE_WRITERS = [
  'scripts/scrape-westendtheatre-roundups.js',
  'scripts/sweep-we-aggregators.js',
  'scripts/gather-reviews.js',
];

test('every round-up page writer judges the page before writing', () => {
  for (const file of PAGE_WRITERS) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(src, /roundupExcerptsAboutShow\(/, `${file} must call roundupExcerptsAboutShow`);
  }
  const gather = fs.readFileSync(path.join(root, 'scripts/gather-reviews.js'), 'utf8');
  // Archived replay and live fetch are separate paths; both are guarded.
  assert.equal((gather.match(/roundupExcerptsAboutShow\(wetReviews|roundupExcerptsAboutShow\(reviews/g) || []).length, 2);
});

test('the opening-night WET discovery yields no excerpt text to copy', () => {
  const { parseWetRenderedBlocks } = require(path.join(root, 'scripts/lib/wet-roundup-discover.js'));
  const rows = parseWetRenderedBlocks('<div><h3 class="reviewnewpubhead">The Stage</h3><p class="reviewnewstars">★★★★</p><p>Quote text.</p></div>');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].excerpt, undefined);
});

test('the sweep writer, run for real, writes nothing from the wrong round-up', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro10053-'));
  try {
    const script = `
      const { writePageRows } = require(${JSON.stringify(path.join(root, 'scripts/sweep-we-aggregators.js'))});
      const rows = ${JSON.stringify(producersRows)}.map(r => ({ ...r, showId: ${JSON.stringify(show.id)},
        outletId: 'times-uk', outlet: 'The Times', criticName: 'A Critic', source: 'westendtheatre' }));
      rows.pageTitle = 'The Producers reviews round-up';
      process.stdout.write('WROTE=' + writePageRows(rows, ${JSON.stringify(show)}, 'WET'));
    `;
    const out = execFileSync(process.execPath, ['-e', script], { env: { ...process.env, REVIEW_TEXTS_DIR: dir }, encoding: 'utf8' });
    assert.match(out, /WROTE=0$/);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
