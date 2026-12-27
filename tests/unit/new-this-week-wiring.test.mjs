// BRO-9645: the places that must point at /browse/new-this-week. Source-level, like
// browse-first-card-above-fold.test.mjs. Also verified live (menu click, llms.txt, sitemap shard).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const read = f => readFileSync(`${root}/${f}`, 'utf8');

test('menu links to the page next to What\u2019s Playing', () => {
  const menu = read('src/components/HamburgerMenu.tsx');
  assert.match(menu, /href="\/browse\/new-this-week"[^>]*>New This Week</);
  assert.ok(menu.indexOf('/browse/whats-playing') < menu.indexOf('/browse/new-this-week'));
});

test('llms.txt lists the page', () => {
  assert.match(read('src/app/llms.txt/route.ts'), /\[New This Week\]\(\$\{BASE_URL\}\/browse\/new-this-week\)/);
});

test('sitemap lists the page only when it has rows (an empty week is noindex)', () => {
  const sm = read('src/app/sitemap.ts');
  assert.match(sm, /buildNewThisWeek\(\)\.total > 0[\s\S]{0,200}\/browse\/new-this-week/);
  assert.match(read('src/app/browse/new-this-week/page.tsx'), /total === 0 \? \{ index: false/);
});

test('page renders from the shared selection, never invents rows', () => {
  const page = read('src/app/browse/new-this-week/page.tsx');
  assert.match(page, /buildNewThisWeek\(\)/);
  assert.match(page, /sections\.map/);
});
