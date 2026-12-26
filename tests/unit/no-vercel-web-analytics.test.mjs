/**
 * BRO-8705: Vercel Web Analytics was removed to cut its per-event bill;
 * PostHog already receives every event. This fails if any site code imports
 * @vercel/analytics again (the package itself is gone from package.json).
 *
 * Run: node --test tests/unit/no-vercel-web-analytics.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (/\.(tsx?|jsx?|mjs)$/.test(ent.name)) out.push(p);
  }
  return out;
}

// Any import form (static, side-effect, dynamic import(), require) and the raw
// script host or route, in site code and in vercel.json's CSP.
const VERCEL_WA = /['"]@vercel\/analytics(\/[^'"]*)?['"]|va\.vercel-scripts\.com|\/_vercel\/insights\/script/;

test('no site code loads Vercel Web Analytics', () => {
  const offenders = walk(path.join(ROOT, 'src')).filter((f) => VERCEL_WA.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(offenders.map((f) => path.relative(ROOT, f)), []);
});

test('vercel.json CSP no longer allows the Web Analytics script host', () => {
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'), /va\.vercel-scripts\.com/);
});

test('the pattern catches every import form (self-check)', () => {
  for (const s of ["import { track } from '@vercel/analytics';", "import '@vercel/analytics/react';", "await import('@vercel/analytics')", 'require("@vercel/analytics")', '<script src="/_vercel/insights/script.js">']) {
    assert.match(s, VERCEL_WA, s);
  }
  assert.doesNotMatch("import { SpeedInsights } from '@vercel/speed-insights/next';", VERCEL_WA);
});

test('@vercel/analytics is not a dependency', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies?.['@vercel/analytics'], undefined);
  assert.equal(pkg.devDependencies?.['@vercel/analytics'], undefined);
});
