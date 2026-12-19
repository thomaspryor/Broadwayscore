// The owner has banned the theater masks emoji site-wide (BRO-8203, Dec 2026).
// Ratchet: the count of existing uses may only go down, and pages already cleaned stay clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const MASKS = '\u{1F3AD}';
// Lower this as the remaining uses are replaced. Never raise it.
const BASELINE = 0;
// Files outside src/ that readers see: the public status page, its generator, and the reply posted on a reader's review submission.
const CLEAN_FILES = ['src/app/my-shows/MyShowsClient.tsx', 'public/status.html', 'scripts/generate-status-page.js', 'scripts/lib/submission-sweep.js', '.github/workflows/process-review-submission.yml', '.github/workflows/update-show-status.yml'];
// Escaped spellings: HTML entities (decimal with leading zeros, hex), JS \u{...} and surrogate pairs, CSS \1f3ad.
const ESCAPED = /&#0*127917;|&#x0*1f3ad;|\\u\{0*1f3ad\}|\\ud83c\\udfad|\\0*1f3ad(?![0-9a-f])/gi;
const countMasks = (text) => text.split(MASKS).length - 1 + (text.match(ESCAPED) || []).length;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(tsx?|jsx?|css|md|json)$/.test(name)) out.push(p);
  }
  return out;
}

test('cleaned files contain no theater masks emoji', () => {
  for (const f of CLEAN_FILES) {
    assert.equal(countMasks(readFileSync(f, 'utf8')), 0, `${f} uses the banned theater masks emoji`);
  }
});

test('theater masks emoji count under src/ never grows', () => {
  // Also count the escaped spellings (&#127917; / &#x1F3AD; / \u{1F3AD} / \uD83C\uDFAD): the footer's
  // Off-West End card hid one as an HTML entity and the literal-only count missed it (BRO-9347).
  const count = walk('src').reduce((n, f) => n + countMasks(readFileSync(f, 'utf8')), 0);
  assert.ok(count <= BASELINE, `Found ${count} uses of the banned theater masks emoji (baseline ${BASELINE}). Use an SVG icon instead.`);
});

test('escaped spellings are caught', () => {
  for (const t of ['&#127917;', '&#0127917;', '&#x1F3AD;', '\\u{1F3AD}', '\\uD83C\\uDFAD', "content: '\\1f3ad'"]) {
    assert.equal(countMasks(t), 1, t);
  }
  assert.equal(countMasks('\\1f3ada'), 0);
});
