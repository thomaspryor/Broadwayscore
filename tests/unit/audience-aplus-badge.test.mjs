// Every audience grade badge filled with the grade's flat color must give A+
// the shared .audience-top-grade treatment (gradient + shimmer) instead.
// The show page header and compact list badges missed it (owner, 2026-12-15, BRO-9401).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../../src');
const FILL = /\b(?:background|backgroundColor)\s*:\s*([A-Za-z_$][\w$]*[gG]rade[\w$]*)!?\.color\b/;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx|jsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

export function findBadgesMissingTopGrade(files) {
  const misses = [];
  for (const f of files) {
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!FILL.test(line)) return;
      // Comments don't count: the A+ check has to be code (reviewer, BRO-9401).
      const ctx = lines.slice(Math.max(0, i - 6), i + 1)
        .map((l) => l.replace(/\{?\/\*.*?\*\/\}?/g, '').replace(/\/\/.*$/, ''))
        .join('\n');
      if (!/A\+|isAplus|isTopGrade|audience-top-grade/.test(ctx)) misses.push(`${path.relative(ROOT, f)}:${i + 1}`);
    });
  }
  return misses;
}

test('audience grade badges give A+ the gradient + shimmer, not the flat color', () => {
  assert.deepEqual(findBadgesMissingTopGrade(walk(ROOT)), []);
});
