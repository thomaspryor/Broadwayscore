// BRO-7049: a line-clamp-2+ block with a single word wider than its column
// clips that word mid-letter ("Pornobiography", "Götterdämmerung") instead
// of ending in the clamp ellipsis. `break-words` (overflow-wrap: break-word)
// wraps only words that do not fit, so it is safe on every clamped block.
// Every line in src/ that applies line-clamp-2 or more must also apply
// break-words on the same class string. line-clamp-1 / truncate ellipsize a
// single word already and are not checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(tsx|jsx)$/.test(name)) out.push(p);
  }
  return out;
}

// The class string containing a line-clamp-N (N>=2) token: the quoted or
// backticked segment around it, so a ternary branch is checked on its own.
const CLAMP_SEGMENT = /["'`]([^"'`]*\bline-clamp-[2-9]\b[^"'`]*)["'`]/g;

export function unwrappedClamps(src) {
  const bad = [];
  src.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(CLAMP_SEGMENT)) {
      if (!/\bbreak-words\b/.test(m[1])) bad.push(`${i + 1}: ${m[1].trim()}`);
    }
  });
  return bad;
}

test('every multi-line clamp in src/ wraps a too-long word', () => {
  const files = walk('src');
  let checked = 0;
  const bad = [];
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    if (!/line-clamp-[2-9]/.test(src)) continue;
    checked++;
    for (const b of unwrappedClamps(src)) bad.push(`${f}:${b}`);
  }
  assert.ok(checked >= 10, `expected 10+ files with multi-line clamps, found ${checked}`);
  assert.deepEqual(bad, [], `add break-words next to line-clamp:\n${bad.join('\n')}`);
});

test('the checker flags a clamp without break-words and passes one with it', () => {
  assert.equal(unwrappedClamps('<h3 className="font-bold line-clamp-2">').length, 1);
  assert.equal(unwrappedClamps('<p className={`x ${e ? "" : "line-clamp-3"}`}>').length, 1);
  assert.equal(unwrappedClamps('<h3 className="line-clamp-2 break-words">').length, 0);
  assert.equal(unwrappedClamps('<h3 className="truncate line-clamp-1">').length, 0);
});
