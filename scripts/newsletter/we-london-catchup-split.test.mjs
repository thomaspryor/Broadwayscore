// LIVE-DATA-LANE: reads data/reviews.json (untracked core data); data/shows.json (untracked core data); data/newsletter-state.json. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// Regression guard for BRO-8520 (owner, 2026-11-29): the West End weekly for
// week 2026-11-23 said "9 openings" in the intro but listed 18 shows under
// one "Opened in London" heading, because grace-window catch-ups (shows that
// opened in the two weeks before and were not in an earlier issue) shared
// the heading with this week's openings. They now sit under their own
// "Also opened recently" heading, so the main heading holds only this
// week's openings.
//
// Drives the real generator (CLAUDE.md §15). Safe on live data: the named
// shows' opening dates are fixed history, and a newer show cannot enter a
// past week's window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'newsletter-state-sandbox-'));
const STATE = path.join(STATE_DIR, 'newsletter-state.json');
fs.copyFileSync(path.join(repoRoot, 'data/newsletter-state.json'), STATE);
process.on('exit', () => { try { fs.rmSync(STATE_DIR, { recursive: true, force: true }); } catch { /* no-op */ } });

const WEEK_START = '2026-11-23';
const IN_WEEK = 'The Afronauts';           // opened Mon Nov 23
const CATCH_UP = 'Desire Under the Elms';   // opened Sat Nov 14, not in an earlier WE issue

test('WE edition keeps grace-window catch-ups out from under the main London heading', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-london-split-test-'));
  try {
    execFileSync('node', [path.join(repoRoot, 'scripts/newsletter/generate.mjs'), WEEK_START], {
      cwd: repoRoot,
      env: { ...process.env, NEWSLETTER_EDITION: 'west-end', NEWSLETTER_OUT_DIR: outDir, NEWSLETTER_STATE_PATH: STATE },
      stdio: 'pipe',
      timeout: 60_000,
    });
    const html = fs.readFileSync(path.join(outDir, `A-${WEEK_START}.html`), 'utf8');
    const main = html.search(/Opened (in London|Off West End|in the West End)</);
    const late = html.indexOf('Also opened recently');
    assert.ok(main >= 0, 'expected an Opened in London heading');
    assert.ok(late > main, 'expected an "Also opened recently" heading after the main London heading');
    const inWeekAt = html.indexOf(IN_WEEK, main);
    const catchUpAt = html.indexOf(CATCH_UP, main);
    assert.ok(inWeekAt > main && inWeekAt < late, `${IN_WEEK} (in-week) must sit under the main heading`);
    const seeAllAt = html.indexOf('Explore the full West End Scorecard', late);
    assert.ok(seeAllAt > late, 'expected the West End see-all link to close the London block');
    assert.ok(catchUpAt > late && catchUpAt < seeAllAt, `${CATCH_UP} (catch-up) must sit under "Also opened recently", not the main heading`);
    // Every "Opened <date>" line between the two headings is inside the week.
    const block = html.slice(main, late);
    const dates = [...block.matchAll(/Opened (Mon|Tue|Wed|Thu|Fri|Sat|Sun) Nov (\d+)/g)].map(m => Number(m[2]));
    assert.ok(dates.length > 0, 'expected opening dates under the main heading');
    for (const d of dates) assert.ok(d >= 23 && d <= 29, `main London heading lists a show that opened Nov ${d}, outside the week`);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
