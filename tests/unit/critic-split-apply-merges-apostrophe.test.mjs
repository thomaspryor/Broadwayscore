// BRO-9034 class guard: audit-critic-splits --apply must write an alias that normalizeCritic() can find.
// normalizeCritic() looks aliases up by the exact lower-cased byline, so a de-slugged variant
// ("aubrey d arminio") never matched "Aubrey D'Arminio" and the split stayed open after --apply.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { applyMerges } = require('../../scripts/audit-critic-splits.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');

test('applyMerges records the real byline spelling, apostrophe included', (t) => {
  const file = path.join(makeTmpDir(t, 'aliases-'), 'a.json');
  fs.writeFileSync(file, JSON.stringify({ aliases: {} }));
  const pair = {
    verdict: 'merge',
    canonical: { slug: 'aubry-d-arminio', name: "Aubry D'Arminio" },
    variant: { slug: 'aubrey-d-arminio', name: "Aubrey D'Arminio", spellings: ["Aubrey D'Arminio"] },
  };
  assert.ok(applyMerges([pair], file) >= 1);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(doc.aliases['aubry-d-arminio'].includes("aubrey d'arminio"), JSON.stringify(doc.aliases));
});

test('applyMerges keeps the hyphen in a hyphenated byline so the exact lookup finds it', (t) => {
  const file = path.join(makeTmpDir(t, 'aliases-'), 'a.json');
  fs.writeFileSync(file, JSON.stringify({ aliases: {} }));
  const pair = {
    verdict: 'merge',
    canonical: { slug: 'mary-jane-oneil', name: "Mary Jane O'Neil" },
    variant: { slug: 'mary-jane-o-neil', name: "Mary-Jane O'Neil", spellings: ["Mary-Jane O'Neil"] },
  };
  assert.ok(applyMerges([pair], file) >= 1);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(doc.aliases['mary-jane-oneil'].includes("mary-jane o'neil"), JSON.stringify(doc.aliases));
});
