// BRO-6843: render the real ShowSearchDropdown and drive its live-catalog
// "+ Add" row through the overlapping-attempt race the ship-check reviewers
// found. Only the network edge (mezzanine search, search index fetch) is
// faked; the component's own add/clear logic runs as shipped.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const Module = require('node:module');
const loader = require('ts-node').register({
  skipProject: true,
  transpileOnly: true,
  compilerOptions: {
    module: 'CommonJS', moduleResolution: 'Node10', target: 'ES2022', esModuleInterop: true,
    jsx: 'react-jsx', allowJs: true,
  },
});
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (id, ...args) {
  return resolveFilename.call(this, id.startsWith('@/')
    ? fileURLToPath(new URL(`../../src/${id.slice(2)}`, import.meta.url))
    : id, ...args);
};

const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
const savedGlobals = {};
for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'fetch']) {
  savedGlobals[k] = Object.getOwnPropertyDescriptor(globalThis, k);
}
const setGlobal = (k, v) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
setGlobal('window', dom.window);
setGlobal('document', dom.window.document);
setGlobal('navigator', dom.window.navigator);
setGlobal('HTMLElement', dom.window.HTMLElement);
setGlobal('Node', dom.window.Node);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// The local search index: empty, so every query falls through to the live lookup.
setGlobal('fetch', async () => ({ ok: true, json: async () => [] }));

// Fake the live catalog edge so no Supabase client is created.
const CANDIDATE = { id: 'test-show', mezzShowId: null, mezzProdId: 'p1', title: 'Test Show', venue: null, city: null, country: null, category: 'play', openingDate: null, posterUrl: null, ratingsCount: 0 };
const mezzPath = require.resolve('../../src/lib/mezzanine-search.ts');
require.cache[mezzPath] = {
  id: mezzPath, filename: mezzPath, loaded: true,
  exports: { searchMezzanineCatalog: async () => [CANDIDATE], MEZZANINE_SEARCH_ERROR_COPY: {} },
};

after(() => {
  Module._resolveFilename = resolveFilename;
  loader.enabled(false);
  delete require.cache[mezzPath];
  for (const [k, d] of Object.entries(savedGlobals)) {
    if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k];
  }
});

const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');
const ShowSearchDropdown = require('../../src/components/show-cards/ShowSearchDropdown').default;

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
const byText = (root, re) => [...root.querySelectorAll('button')].find((b) => re.test(b.textContent));

async function typeQuery(input, value) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  await flush();
}

async function searchLive(root) {
  const btn = byText(root, /wider theater catalog/);
  assert.ok(btn, 'live search offered for an unknown show');
  await act(async () => { btn.click(); });
  await flush();
}

test('a stale failed add does not reset a newer add of the same show (re-search in between)', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const pending = [];
  const onLiveSelect = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(ShowSearchDropdown, { onSelect() {}, onClose() {}, renderAction: () => null, enableLiveLookup: true, onLiveSelect }));
  });
  const input = container.querySelector('input');

  await typeQuery(input, 'Test Show');
  await searchLive(container);
  const row = () => byText(container, /Test Show/);
  await act(async () => { row().click(); });
  await flush();
  assert.match(row().textContent, /Adding\.\.\./, 'first attempt shows Adding...');

  // The person edits the query and searches again while the first add hangs.
  await typeQuery(input, 'Test Show ');
  await searchLive(container);
  assert.match(row().textContent, /\+ Add/, 'a new query resets the row');
  await act(async () => { row().click(); });
  await flush();
  assert.equal(pending.length, 2, 'second attempt started');
  assert.match(row().textContent, /Adding\.\.\./);

  // The first (stale) attempt now fails. The second must keep its state.
  await act(async () => { pending[0].reject(new Error('network')); });
  await flush();
  assert.match(row().textContent, /Adding\.\.\./, 'stale failure must not reset the newer add');
  assert.equal(row().disabled, true, 'row stays locked, so no duplicate add');

  // The current attempt fails: the row is tappable again.
  await act(async () => { pending[1].resolve(false); });
  await flush();
  assert.match(row().textContent, /\+ Add/);
  assert.equal(row().disabled, false);

  await act(async () => { root.unmount(); });
});
