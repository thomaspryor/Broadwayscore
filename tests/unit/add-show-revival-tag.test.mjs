/**
 * BRO-9589: add-show refuses a "revival" tag next to isRevival:false (validate-data errors on
 * that pair after landing; this catches it at plan time).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { applyAddShow } = require('../../scripts/lib/add-show-action.js');

const plan = JSON.parse(fs.readFileSync(new URL('../../data/pending-fixes/bro-9589.json', import.meta.url), 'utf8'));
const base = (plan.plan.actions || plan.plan).find((a) => a.show.id === 'the-bald-soprano-off-broadway-2026').show;
const withFlags = (tags, isRevival) => ({ type: 'add-show', show: { ...base, tags, isRevival } });

test('revival tag with isRevival:false is refused', () => {
  const r = applyAddShow([], withFlags(['revival'], false));
  assert.equal(r.ok, false);
  assert.match(r.reason, /revival/);
});

test('revival tag with isRevival:true, and no tag with false, are accepted', () => {
  assert.equal(applyAddShow([], withFlags(['revival'], true)).ok, true);
  assert.equal(applyAddShow([], withFlags([], false)).ok, true);
});
