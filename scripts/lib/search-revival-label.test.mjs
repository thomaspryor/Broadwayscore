// BRO-9287: header search tells productions of one title apart (Gypsy 2024 /
// 2008 / 2003) by the opening year beside the title and a "Revival" label.
// Both index entry kinds must carry the flag and the real opening date, and the
// dropdown must print the opening-date year, never the ID-guessed `year`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const gen = fs.readFileSync(path.join(repoRoot, 'scripts/generate-search-shows.js'), 'utf8');
const ui = fs.readFileSync(path.join(repoRoot, 'src/components/HeaderSearch.tsx'), 'utf8');

test('both search index entry kinds carry the revival flag', () => {
  assert.equal((gen.match(/if \(isRevivalShow\(show\)\) entry\.rv = true;/g) || []).length, 2);
});

test('revival rule matches the engine (isRevival, type or tag)', () => {
  const engine = fs.readFileSync(path.join(repoRoot, 'src/lib/engine.ts'), 'utf8');
  assert.match(engine, /isRevival: show\.isRevival \|\| \(show\.type as string\) === 'revival' \|\| \(show\.tags\?\.includes\('revival'\)/);
  assert.match(gen, /show\.isRevival \|\| show\.type === 'revival' \|\| \(Array\.isArray\(show\.tags\) && show\.tags\.includes\('revival'\)\)/);
});

test('both entry kinds carry the opening date the dropdown prints', () => {
  assert.equal((gen.match(/if \(show\.openingDate\) entry\.od = show\.openingDate;/g) || []).length, 2);
});

test('HeaderSearch prints the opening-date year, not the ID-guessed year, in both dropdowns', () => {
  assert.match(ui, /const openingYear = searchResultYear\(show\);/);
  assert.equal((ui.match(/<ResultTitle show=\{show\}/g) || []).length, 2);
  assert.equal((ui.match(/<ResultPlace show=\{show\} \/>/g) || []).length, 2);
});

test('both entry kinds fall back to the first preview date when there is no opening date', () => {
  assert.equal((gen.match(/else if \(show\.previewsStartDate\) entry\.pd = show\.previewsStartDate;/g) || []).length, 2);
});

test('every search result list prints the year through searchResultYear, never od alone or the ID year', () => {
  const helper = fs.readFileSync(path.join(repoRoot, 'src/lib/search-year.ts'), 'utf8');
  assert.match(helper, /\(show\.od \|\| show\.pd\)\?\.slice\(0, 4\)/);
  for (const f of ['src/components/HeaderSearch.tsx', 'src/components/show-cards/ShowSearchDropdown.tsx', 'src/components/CompareShowPicker.tsx']) {
    const src = fs.readFileSync(path.join(repoRoot, f), 'utf8');
    assert.match(src, /searchResultYear\(show\)/, f);
    assert.doesNotMatch(src, /show\.od\??\.slice\(0, 4\)|show\.year \|\|/, f);
  }
});
