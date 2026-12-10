// Every static URL in a breadcrumb schema must be a real page (BRO-9116).
// /browse and /best were crumbs on every browse and best-of page but had no
// index route, so Google saw BreadcrumbList items pointing at 404s.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const APP = path.join(ROOT, 'src/app');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx|ts)$/.test(e.name)) out.push(p);
  }
  return out;
}

function crumbPaths(src) {
  const paths = [];
  const re = /generateBreadcrumbSchema\(\[([\s\S]*?)\]\)/g;
  let m;
  while ((m = re.exec(src))) {
    for (const u of m[1].matchAll(/url:\s*`\$\{BASE_URL\}(\/[^`$]*)`/g)) paths.push(u[1]);
  }
  return paths;
}

// A crumb may point at a path vercel.json redirects, if the redirect lands on a real page.
const redirects = new Map(
  (JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8')).redirects || []).map((r) => [r.source, r.destination]),
);

function routeExists(p) {
  const dir = path.join(APP, p.replace(/^\//, ''));
  return fs.existsSync(path.join(dir, 'page.tsx')) || fs.existsSync(path.join(dir, 'page.ts'));
}

test('breadcrumb schema URLs point at real pages', () => {
  const bad = [];
  for (const file of walk(APP)) {
    for (const p of crumbPaths(fs.readFileSync(file, 'utf8'))) {
      if (p === '' || p === '/') continue;
      if (routeExists(p)) continue;
      const dest = redirects.get(p);
      if (dest && routeExists(dest)) continue;
      bad.push(`${path.relative(ROOT, file)} -> ${p}${dest ? ` (redirects to ${dest}, which has no page)` : ''}`);
    }
  }
  assert.deepEqual(bad, [], `breadcrumbs pointing at pages that do not exist:\n${bad.join('\n')}`);
});

test('crumbPaths extracts static breadcrumb URLs', () => {
  const sample = "generateBreadcrumbSchema([{ name: 'Home', url: BASE_URL }, { name: 'Browse', url: `${BASE_URL}/browse` }, { name: t, url: `${BASE_URL}/browse/${slug}` }])";
  assert.deepEqual(crumbPaths(sample), ['/browse']);
});
