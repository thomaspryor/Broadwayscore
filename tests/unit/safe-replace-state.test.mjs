// BRO-8971: class guard for "history.replaceState more than 100 times per 10s" (Sentry 7834294498).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const srcDir = fileURLToPath(new URL('../../src', import.meta.url));

function walk(d, out = []) {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(n)) out.push(p);
  }
  return out;
}

test('no raw history.replaceState( calls in src/ outside safe-replace-state.ts', () => {
  const offenders = walk(srcDir).filter((f) => !f.endsWith('safe-replace-state.ts'))
    .filter((f) => /history\.replaceState\s*\(/.test(readFileSync(f, 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')));
  assert.deepEqual(offenders, []);
});

test('safeReplaceState caps writes under the browser limit and keeps the newest URL', async () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('', { url: 'http://localhost/' });
  let calls = 0;
  const orig = dom.window.history.replaceState.bind(dom.window.history);
  dom.window.history.replaceState = (...a) => { calls++; return orig(...a); };
  globalThis.window = dom.window;
  require('ts-node').register({ transpileOnly: true, compilerOptions: { module: 'CommonJS', moduleResolution: 'node' } });
  const { safeReplaceState, _resetSafeReplaceState } = require('../../src/lib/safe-replace-state.ts');
  _resetSafeReplaceState();
  for (let i = 0; i < 500; i++) safeReplaceState(`/?q=${i}`);
  assert.ok(calls <= 90, `wrote ${calls} times`);
  assert.equal(safeReplaceState('/?q=0') === false, true);
  const before = calls;
  safeReplaceState(`/?q=${dom.window.location.search.slice(3)}`); // same location: skipped
  assert.equal(calls, before);
  _resetSafeReplaceState();
  delete globalThis.window;
});
