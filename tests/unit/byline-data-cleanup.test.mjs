// LIVE-DATA-LANE: reads data/outlet-registry.json and the pending fix plan, which bots and fix runs change. Runs in check-corpus-drift, not test.yml's blocking batch (BRO-8577).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const registry = require('../../data/outlet-registry.json');
const plan = require('../../data/pending-fixes/bro-8577.json');
const { shouldFillDefaultCritic } = require('../../scripts/lib/critic-fill-rules.js');

test('single-author blogs provide their critic to existing fill callers', () => {
  for (const [id, name] of Object.entries({ juliarank: 'Julia Rank', liamodell: "Liam O'Dell", susanelkin: 'Susan Elkin' })) {
    assert.equal(registry.outlets[id].defaultCritic, name);
    assert.equal(shouldFillDefaultCritic(registry.outlets[id]), true);
  }
  assert.ok(registry.outlets.ap.aliases.includes('mark-kennedy'));
});

test('approved fix plan corrects confirmed bad Ross bylines', () => {
  for (const [file, oldValue] of [
    ['rope-off-broadway-2026/frontmezzjunkies--ross-two.json', 'Ross Two'],
    ['other-desert-cities-2026/frontmezzjunkies--ross-california.json', 'Ross California'],
  ]) {
    assert.ok(plan.plan.actions.some(a => a.type === 'review-field-edit' && a.file === file && a.field === 'criticName' && a.oldValue === oldValue && a.newValue === 'Ross'), file);
  }
});
