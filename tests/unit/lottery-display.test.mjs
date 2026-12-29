// BRO-10235: numbers and labels a picture review caught printing wrong.
// Each test calls the real function, or scans every page that could repeat the mistake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const root = path.resolve(new URL('../..', import.meta.url).pathname);
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const { anyRush, programLabel, tidyRush, ACCESS_PROGRAM_NAMES } = require('../../scripts/lib/special-lottery.js');
const { mobileLotteryRush } = require('../../scripts/lib/mobile-feed-fields.js');

const sources = () => execFileSync('git', ['ls-files', '-co', '--exclude-standard', 'src'], { cwd: root, encoding: 'utf8' })
  .split('\n').filter((f) => /\.tsx?$/.test(f) && fs.existsSync(path.join(root, f)));

test('a program name never repeats the price printed beside it', () => {
  assert.equal(programLabel('MTC $35'), 'MTC');
  assert.equal(programLabel('$15 Anniversary Lottery'), 'Anniversary Lottery');
  assert.equal(programLabel('15th anniv.'), '15th Anniversary');
  assert.equal(programLabel('Club 2064'), 'Club 2064');
  assert.equal(programLabel('$35'), '$35', 'never empty');
  assert.equal(programLabel(undefined), undefined);
  for (const name of ACCESS_PROGRAM_NAMES) assert.doesNotMatch(programLabel(name), /[$£]\d/);
  assert.equal(mobileLotteryRush({ specialLottery: { name: 'MTC $35', price: 35 } }).sl.nm, 'MTC');
  assert.match(read('src/lib/data-lottery.ts'), /labelSpecial\(tidyRush\(nameTodayTixOptions/);
  assert.match(read('scripts/generate-mobile-data.js'), /name: programLabel\(clean\.specialLottery\.name\)/);
});

const DISCOUNT_PAGES = ['', 'west-end/'].flatMap((m) => ['lotteries', 'rush', 'standing-room'].map((p) => `src/app/${m}${p}/page.tsx`));
test('entry times on the lottery, rush and standing room pages are never cut off', () => {
  for (const f of DISCOUNT_PAGES) {
    for (const block of read(f).match(/<(p|span) className="[^"]*\b(?:truncate|line-clamp-\d)\b[^"]*">[\s\S]*?<\/\1>/g) || []) {
      assert.doesNotMatch(block, /\.time\b/, `${f} cuts off an entry time: ${block.slice(0, 120)}`);
    }
    // Taller text must not stretch the poster box, which crops the art.
    assert.doesNotMatch(read(f), /flex-shrink-0 w-24[^"]*aspect-/, `${f}: poster needs self-start`);
    assert.doesNotMatch(read(f), /\.time\??\.split\(/, `${f}: "10 AM Monday-Saturday, 12 PM Sunday" must keep Sunday`);
  }
});

test('lottery, rush, standing room, discount and best value tables show every row on the page, not in a box that scrolls', () => {
  const tables = { 'src/components/SortableLotteryRushTables.tsx': 3, 'src/app/discount-tickets/DiscountTicketsTable.tsx': 1, 'src/app/best-value/BestValueTable.tsx': 1 };
  for (const [f, count] of Object.entries(tables)) {
    const src = read(f);
    assert.equal((src.match(/"table-sticky-page"/g) || []).length, count, f);
    // overflow-hidden or a scroll box between the table and the page stops the headers sticking.
    assert.doesNotMatch(src, /table-sticky-head|card overflow-hidden/, f);
  }
  assert.match(read('src/app/globals.css'), /main:has\([^)]*\.table-sticky-page\) \{\s*overflow-x: clip;/, '<main> must not be the scroller');
});

test('no page blames extra performances or prices for capacity above 100%', () => {
  for (const f of sources()) assert.doesNotMatch(read(f), /100%[^'"`<]{0,60}(extra performances|premium pricing)/i, f);
});

test('an app-only rush is a digital rush wherever it is stored; a window rush never is', () => {
  const app = { type: 'digital', price: 40, platform: 'TodayTix' };
  assert.deepEqual(tidyRush({ rush: app }), { rush: null, digitalRush: app });
  for (const row of [{ rush: { ...app, location: 'Box office' } }, { rush: { type: 'general', price: 25, platform: 'show website' } }, { rush: { type: 'digital', price: 40 } }]) {
    assert.equal(tidyRush(row), row);
  }
});

// 18 shows had only an app rush, and seven screens plus the welcome email that
// asked for `rush` alone said "Discount Tickets" or nothing for them.
test('one-price readers take whichever rush the show has', () => {
  const app = { price: 45, platform: 'TodayTix' };
  assert.equal(anyRush({ digitalRush: app }), app);
  assert.equal(anyRush({ rush: { price: 40 }, digitalRush: app }).price, 40);
  assert.equal(anyRush({ rush: { price: 49 }, digitalRush: app }), app);
  assert.equal(anyRush({}), null);
  const files = [...sources(), 'scripts/send-welcome-series.js'];
  // DiscountTicketsTable gets rows whose `rush` its page already picked. A page may list both
  // rushes side by side, but once it asks anyRush, one right reader must not excuse a blind one.
  const blind = files.filter((f) => !f.endsWith('DiscountTicketsTable.tsx')).flatMap((f) => {
    const text = read(f);
    if (!/anyRush/.test(text) && /digitalRush/.test(text)) return [];
    const lines = text.split('\n');
    return lines.flatMap((line, i) =>
      /\b(?:lr|lotteryRush|lotteryData|sroData|rushData|data)\??\.rush\b/.test(line)
      && !/anyRush|digitalRush/.test(lines.slice(i, i + 3).join('\n')) ? [`${f}:${i + 1}`] : []);
  });
  assert.deepEqual(blind, []);
});

test('list items carry one bullet, and the guide counts only the shows it lists', () => {
  const doubled = sources().filter((f) => /<li[^>]*>\s*•/.test(read(f)));
  assert.deepEqual(doubled, []);
  assert.match(read('src/app/guides/cheap-broadway-tickets/page.tsx'), /lotteryShowCount = openShowsWithDiscounts\./);
});

test('a theater blurb never gives another building year than the facts beside it', () => {
  let checked = 0;
  const walk = (o, name) => {
    if (!o || typeof o !== 'object') return;
    if (o.yearBuilt) {
      const year = String(o.yearBuilt);
      for (const m of JSON.stringify(o).matchAll(/\bbuilt (?:by [A-Z][\w .]+ )?in (\d{4})/gi)) { checked++; assert.equal(m[1], year, name); }
    }
    for (const [k, v] of Object.entries(o)) walk(v, k);
  };
  walk(JSON.parse(read('data/theater-metadata.json')), 'root');
  assert.ok(checked >= 2);
});
