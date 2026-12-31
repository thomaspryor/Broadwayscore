// LIVE-DATA-LANE: runs the real validate-data.js --shows-only, which reads core data files CI commits.
// BRO-8228: the validator run behind the plan gate still reports each real incident row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runShowChecks } = require('./plan-shows-gate.js');
const ROOT = path.join(import.meta.dirname, '..', '..');
const row = (id, over) => ({ id, slug: id, title: id, ...over });

test('the real validator names each past incident on the rows a plan leaves', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-shows-test-'));
  try {
    const row = (over) => ({ status: 'closed', category: 'off-broadway', type: 'play', venue: 'The Tank', openingDate: '2026-03-14', closingDate: '2026-03-21', slug: over.id, ...over });
    const file = path.join(dir, 'shows.json');
    fs.writeFileSync(file, JSON.stringify({ _meta: {}, shows: [
      row({ id: 'the-choir-of-man-off-west-end-2026', title: 'The Choir of Man', category: 'off-west-end', venue: 'New Wimbledon Theatre' }),
      row({ id: 'the-choir-of-man-uk-tour-regional-2026', title: 'The Choir of Man', category: 'regional', market: 'regional', venue: 'New Wimbledon Theatre, London (UK and Ireland Tour)' }),
      row({ id: 'the-bald-soprano-off-broadway-2026', title: 'The Bald Soprano', isRevival: false, tags: ['revival'], openingDate: '2026-04-02', closingDate: '2026-04-20' }),
      row({ id: 'the-full-monty-regional-2027', title: 'THE FULL MONTY', category: 'regional', market: 'regional', venue: 'Berkeley Rep, Berkeley, CA', openingDate: '2026-05-02', closingDate: '2026-05-20' }),
      row({ id: 'liberace-and-liza-a-tribute-west-end-2026', title: 'Liberace & Liza: A Tribute', category: 'west-end', venue: 'Lyric Theatre', openingDate: '2026-06-24', closingDate: null }),
    ] }));
    const { exitCode, output } = runShowChecks(ROOT, file);
    assert.equal(exitCode, 1);
    assert.match(output, /❌ FAILED: \d+ error\(s\) found/);
    for (const re of [
      /❌ ERROR: .*\(the-choir-of-man-off-west-end-2026\) has openingDate identical/,
      /❌ ERROR: .*\(the-bald-soprano-off-broadway-2026\) has isRevival:false but a "revival" tag/,
      /❌ ERROR: .*\(the-full-monty-regional-2027\) looks shouted/,
      /❌ ERROR: .*\(liberace-and-liza-a-tribute-west-end-2026\) is a closed West End show with no closingDate/,
    ]) assert.match(output, re);
    assert.doesNotMatch(output, /Aggregator|reviews from reviews\.json/, 'only the show checks run');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
