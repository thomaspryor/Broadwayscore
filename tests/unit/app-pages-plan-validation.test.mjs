import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const plan = readFileSync(new URL('../../memory/app-pages-plan.md', import.meta.url), 'utf8');

test('decision record includes decisions, review, approval and sequencing', () => {
  for (const section of ['Inventory and budgets', 'Phasing and dependencies', 'Plan review', 'Owner approval']) {
    assert.match(plan, new RegExp(`^## ${section}$`, 'm'), `missing ${section}`);
  }
  assert.match(plan, /2026-12-15.*OWNER-CLEARED/);
  assert.match(plan, /six reviewers/i);
  assert.match(plan, /universal links/i);
});

test('each required page family has an approach and three numeric budgets', () => {
  for (const family of ['Critics', 'Cast and creative', 'Tonys', 'Rankings and comparisons', 'Box office', 'Guides and methodology', 'Lists and reviews', 'Theater map', 'Audience buzz', 'Beat the Critics']) {
    const line = plan.split('\n').find(row => row.startsWith(`| ${family} |`));
    assert.ok(line, `missing ${family}`);
    assert.match(line, /\| (native|web view|native and web view) \|/i, `${family}: missing approach`);
    assert.match(line, /\| \d+ \| \d+ \| \d+ \|/, `${family}: missing numeric budgets`);
  }
});
