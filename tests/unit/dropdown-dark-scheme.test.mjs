// iPhones draw a <select>'s arrow for a light page unless told the page is dark: near-black on our dark boxes (BRO-10282).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('every dropdown is told the site is dark', () => {
  const css = readFileSync(new URL('../../src/app/globals.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /(^|[}\s])select\s*\{[^}]*color-scheme:\s*dark/);
});
