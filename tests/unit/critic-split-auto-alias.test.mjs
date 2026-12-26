// BRO-8217 class guard: a 'merge' critic page split must be aliased by a machine, daily,
// before the live gate "reviews.json: no NEW critic page split by a byline spelling
// variant" looks. Four cards (BRO-7222/7855/8143/9034) each hand-ran
// `audit-critic-splits.js --apply` because (1) no daily step ran it, (2) the weekly
// applier (detect-critic-typos.js) exited before its split pass in any week with no
// filename typo, and (3) that copy recorded only the de-slugged form.
// Pure code + workflow YAML; reads no live data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..', '..');
const { recordMergeAliases } = require('../../scripts/audit-critic-splits.js');

const mergePair = {
  verdict: 'merge',
  canonical: { slug: 'aubry-d-arminio', name: "Aubry D'Arminio" },
  variant: { slug: 'aubrey-d-arminio', name: "Aubrey D'Arminio", spellings: ["Aubrey D'Arminio"] },
};

test('recordMergeAliases writes the real byline spelling for merge pairs only', () => {
  const aliases = {};
  const reviewPair = {
    verdict: 'review',
    canonical: { slug: 'gaurav-singh-nijjer', name: 'Gaurav Singh Nijjer' },
    variant: { slug: 'gaurav-singh', name: 'Gaurav Singh', spellings: ['Gaurav Singh'] },
  };
  assert.ok(recordMergeAliases(aliases, [mergePair, reviewPair]) >= 1);
  assert.ok(aliases['aubry-d-arminio'].includes("aubrey d'arminio"), JSON.stringify(aliases));
  assert.equal(aliases['gaurav-singh-nijjer'], undefined, 'a review pair must stay for a human');
});

test('detect-critic-typos.js uses the shared writer and reaches its split pass in a week with no filename typo', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'detect-critic-typos.js'), 'utf8');
  const splitPass = src.indexOf("require('./audit-critic-splits')");
  assert.ok(splitPass > 0, 'the reviews.json split pass is gone');
  assert.match(src.slice(splitPass, splitPass + 1200), /recordMergeAliases\(/, 'must record through recordMergeAliases (one writer, BRO-9034 forms)');
  // Every process.exit before the split pass must be the --dry-run exit. An exit on
  // "no filename typos" made the split pass dead code in the normal week.
  const before = src.slice(0, splitPass);
  const exits = [...before.matchAll(/process\.exit\(/g)].map(m => m.index);
  for (const at of exits) {
    const ctx = before.slice(Math.max(0, at - 200), at);
    assert.match(ctx, /if \(dryRun\)/, `process.exit before the split pass outside the dry-run branch:\n${ctx}`);
  }
});

test('check-corpus-drift.yml auto-aliases critic splits daily, before the live-data gate', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'check-corpus-drift.yml'), 'utf8');
  const name = '- name: Auto-alias critic byline splits before the live-data check';
  const start = yml.indexOf(name);
  assert.ok(start > 0, 'the auto-alias step is missing');
  const rest = yml.slice(start + name.length);
  const next = rest.search(/\n {6}- name: /);
  const step = yml.slice(start, start + name.length + (next === -1 ? rest.length : next));
  assert.match(step, /node scripts\/audit-critic-splits\.js --apply/);
  assert.match(step, /continue-on-error: true/);
  assert.match(step, /::warning::/, 'a failed heal must be visible');
  assert.match(step, /git add data\/auto-critic-aliases\.json/);
  assert.match(step, /bash scripts\/lib\/push-with-retry\.sh/);
  const coreData = yml.indexOf('uses: ./.github/actions/checkout-core-data');
  const gate = yml.indexOf('- name: Live-data assertions');
  assert.ok(coreData > 0 && coreData < start, 'must run after the core-data checkout (needs data/reviews.json)');
  assert.ok(gate > start, 'must run before the Live-data assertions step');
});
