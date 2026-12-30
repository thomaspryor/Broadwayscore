// BRO-10298: code the browser loads must not use Node's Buffer. The build answers
// it with a 7 KB polyfill, and one use reached every page of the site.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const EXT = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js'];
const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]|\b(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g;
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
const usesBuffer = (s) => /\bBuffer\s*\.\s*\w+\s*\(/.test(strip(s));

function resolve(spec, from) {
  const base = spec.startsWith('@/') ? path.join(ROOT, 'src', spec.slice(2)) : spec.startsWith('.') ? path.resolve(path.dirname(from), spec) : null;
  return base && (EXT.map((e) => base + e).find((f) => fs.existsSync(f) && fs.statSync(f).isFile()) || null);
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) walk(f, out);
    else if (/\.(tsx?|jsx?)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(f);
  }
  return out;
}

test('the check sees a Buffer call and ignores comments and types', () => {
  assert.equal(usesBuffer("return Buffer.byteLength(s, 'utf8');"), true);
  assert.equal(usesBuffer('// Buffer.from(x)\nconst b: Buffer = y;'), false);
});

test('nothing reachable from a "use client" file calls Buffer', () => {
  const via = new Map(walk(path.join(ROOT, 'src')).filter((f) => /^\s*(?:\/\/[^\n]*\n\s*)*['"]use client['"]/.test(fs.readFileSync(f, 'utf8'))).map((f) => [f, null]));
  assert.ok(via.size > 100, `expected 100+ client files, found ${via.size}`);
  const bad = [];
  for (const [f] of via) {
    if (/\.json$/.test(f)) continue;
    const s = fs.readFileSync(f, 'utf8');
    if (usesBuffer(s)) {
      const chain = [];
      for (let x = f; x; x = via.get(x)) chain.push(path.relative(ROOT, x));
      bad.push(chain.join(' <- '));
    }
    for (const m of strip(s).matchAll(IMPORT_RE)) {
      const to = resolve(m[1] || m[2], f);
      if (to && !via.has(to)) via.set(to, f);
    }
  }
  assert.ok([...via.keys()].some((f) => f.endsWith('src/lib/whats-playing.js')), 'the walk no longer reaches whats-playing.js');
  assert.deepEqual(bad, [], `use TextEncoder or btoa instead of Buffer:\n${bad.join('\n')}`);
});
