// LIVE-DATA-LANE: reads data/theater-metadata.json. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-10235: the Helen Hayes page said "built in 2015" beside "1912".
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');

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
