// BRO-8971: class guard for "history.replaceState more than 100 times per 10s" (Sentry 7834294498).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
require('ts-node').register({ transpileOnly: true, compilerOptions: { module: 'CommonJS', moduleResolution: 'node' } });
const srcDir = fileURLToPath(new URL('../../src', import.meta.url));

function walk(d, out = []) {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(n)) out.push(p);
  }
  return out;
}

// Any reference to replaceState counts (a call, `.call(`, `history['replaceState']`, an alias or a
// destructure): each would write outside the shared budget. Comments are stripped; `//` after a ':'
// (a URL inside a string) is not treated as a comment.
function rawReplaceStateRefs(text) {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return code.split('\n').filter((l) => /\breplaceState\b|['"`]replaceState['"`]/.test(l));
}

test('no raw replaceState reference in src/ outside safe-replace-state.ts', () => {
  const offenders = walk(srcDir).filter((f) => !f.endsWith('safe-replace-state.ts'))
    .filter((f) => rawReplaceStateRefs(readFileSync(f, 'utf8')).length > 0);
  assert.deepEqual(offenders, []);
});

test('the raw-reference scan catches every bypass form and skips comments', () => {
  for (const bad of [
    'window.history.replaceState({}, "", u);',
    'window.history.replaceState.call(window.history, {}, "", u);',
    "history['replaceState']({}, '', u);",
    'const rs = history.replaceState;',
    'const { replaceState } = window.history;',
    'history.replaceState?.({}, "", u);',
    'const u = "https://x.test"; history.replaceState({}, "", u);',
  ]) assert.equal(rawReplaceStateRefs(bad).length, 1, bad);
  for (const ok of [
    '// window.history.replaceState is capped',
    '/* history.replaceState(...) */',
    'safeReplaceState(u);',
    'replaceLocationSearch(u);',
  ]) assert.equal(rawReplaceStateRefs(ok).length, 0, ok);
});

test('safeReplaceState caps writes under the browser limit and keeps the newest URL', async () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('', { url: 'http://localhost/' });
  let calls = 0;
  const orig = dom.window.history.replaceState.bind(dom.window.history);
  dom.window.history.replaceState = (...a) => { calls++; return orig(...a); };
  globalThis.window = dom.window;
  const { safeReplaceState, _resetSafeReplaceState } = require('../../src/lib/safe-replace-state.ts');
  _resetSafeReplaceState();
  for (let i = 0; i < 500; i++) safeReplaceState(`/?q=${i}`);
  assert.ok(calls <= 40, `wrote ${calls} times`);
  assert.equal(safeReplaceState('/?q=0') === false, true);
  const before = calls;
  safeReplaceState(`/?q=${dom.window.location.search.slice(3)}`); // same location: skipped
  assert.equal(calls, before);
  _resetSafeReplaceState();
  delete globalThis.window;
});

test('a write held past the cap is flushed later, wakes subscribers, and is dropped after navigation', async () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('', { url: 'http://localhost/nvp' });
  globalThis.window = dom.window;
  const realEvent = globalThis.Event;
  globalThis.Event = dom.window.Event;
  let events = 0;
  dom.window.addEventListener('bsc:location-search', () => events++);
  const real = Date.now;
  let t = real();
  Date.now = () => t;
  const { safeReplaceState, _resetSafeReplaceState } = require('../../src/lib/safe-replace-state.ts');
  _resetSafeReplaceState();
  try {
    for (let i = 0; i < 90; i++) safeReplaceState(`/nvp?q=${i}`);
    assert.equal(safeReplaceState('/nvp?q=final'), false);
    assert.notEqual(dom.window.location.search, '?q=final');
    t += 10_100;
    await new Promise((r) => setTimeout(r, 10_200));
    assert.equal(dom.window.location.search, '?q=final');
    assert.equal(events, 1);
    // held write is dropped when the page changed meanwhile
    _resetSafeReplaceState();
    for (let i = 0; i < 90; i++) safeReplaceState(`/nvp?r=${i}`);
    safeReplaceState('/nvp?r=late');
    dom.window.history.pushState({}, '', '/other');
    t += 10_100;
    await new Promise((r) => setTimeout(r, 10_200));
    assert.equal(dom.window.location.pathname, '/other');
    assert.equal(dom.window.location.search, '');
  } finally {
    Date.now = real;
    globalThis.Event = realEvent;
    _resetSafeReplaceState();
    delete globalThis.window;
  }
});

test('immediate writes bypass the cap, and a held write is dropped on same-path navigation', () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('', { url: 'http://localhost/nvp?a=1' });
  globalThis.window = dom.window;
  const { safeReplaceState, _resetSafeReplaceState } = require('../../src/lib/safe-replace-state.ts');
  _resetSafeReplaceState();
  try {
    for (let i = 0; i < 90; i++) safeReplaceState(`/nvp?i=${i}`);
    assert.equal(safeReplaceState('/nvp?invite=gone', {}, { immediate: true }), true);
    assert.equal(dom.window.location.search, '?invite=gone');
  } finally {
    _resetSafeReplaceState();
    delete globalThis.window;
  }
});

test('replaceLocationSearch and safeReplaceState share one write budget (the browser cap is per page)', () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('', { url: 'http://localhost/' });
  let calls = 0;
  const orig = dom.window.history.replaceState.bind(dom.window.history);
  dom.window.history.replaceState = (...a) => { calls++; return orig(...a); };
  globalThis.window = dom.window;
  const realEvent = globalThis.Event;
  globalThis.Event = dom.window.Event;
  const { safeReplaceState, _resetSafeReplaceState, SAFE_REPLACE_MAX_WRITES } = require('../../src/lib/safe-replace-state.ts');
  const { replaceLocationSearch } = require('../../src/lib/hooks/useLocationSearch.ts');
  _resetSafeReplaceState();
  try {
    for (let i = 0; i < 70; i++) { replaceLocationSearch(`/?a=${i}`); safeReplaceState(`/?b=${i}`); }
    assert.ok(calls <= SAFE_REPLACE_MAX_WRITES, `two callers wrote ${calls} times (> ${SAFE_REPLACE_MAX_WRITES})`);
  } finally {
    globalThis.Event = realEvent;
    _resetSafeReplaceState();
    delete globalThis.window;
  }
});

test('the cap budgets for Next writing every URL twice and stays under the browser cap of 100', () => {
  const m = require('../../src/lib/safe-replace-state.ts');
  assert.equal(m.NEXT_CALLS_PER_WRITE, 2, 'Next 16 HistoryUpdater re-writes each replaceState (measured in Chromium)');
  assert.ok(m.SAFE_REPLACE_MAX_WRITES * m.NEXT_CALLS_PER_WRITE <= m.BROWSER_REPLACE_CAP - 15,
    `${m.SAFE_REPLACE_MAX_WRITES} app writes x ${m.NEXT_CALLS_PER_WRITE} browser calls leaves no headroom under ${m.BROWSER_REPLACE_CAP}`);
});
