// Show-page header pills (owner 2026-12-11): "remove the now playing pill if it
// makes the pills wrap to a second line". Same rule as the app's lib/hero-pills.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { statusPillFits, showStatusPill } from '../../src/lib/hero-status-pill.ts';

test('NOW PLAYING shows only when it fits after the last required pill', () => {
  // 390px phone: pill column ~ 238px; PLAY + OFF-BROADWAY next pill starts at 180, NOW PLAYING ~ 90 wide.
  assert.equal(showStatusPill('open', statusPillFits(238, 180, 90)), false);
  assert.equal(showStatusPill('open', statusPillFits(238, 60, 90)), true);
  assert.equal(statusPillFits(238, 148, 90), true, 'exactly flush fits');
});

test('unmeasured inputs never fit, so NOW PLAYING cannot push content down before layout', () => {
  assert.equal(statusPillFits(0, 0, 0), false);
  assert.equal(statusPillFits(238, 60, 0), false);
});

test('other statuses always show, even when they wrap', () => {
  for (const s of ['closed', 'previews', 'upcoming', 'announced']) assert.equal(showStatusPill(s, false), true, s);
});

test('the show header renders the status through HeroPillRow, not as an always-on pill', () => {
  const hero = readFileSync(new URL('../../src/components/show-page/ShowHeroRedesign.tsx', import.meta.url), 'utf8');
  assert.match(hero, /<HeroPillRow status=\{show\.status\}>/);
  assert.doesNotMatch(hero, /<StatusBadge status=\{show\.status\}/);
  const row = readFileSync(new URL('../../src/components/show-page/HeroPillRow.tsx', import.meta.url), 'utf8');
  assert.match(row, /showStatusPill\(status, fits\)/);
  assert.match(row, /useState\(false\)/, 'hidden until measured');
});
