// Sentry 7917580598 and its twin (BRO-9919): React removed a text node that something outside React
// had already moved, threw NotFoundError, and the whole page became the error screen.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
require('tsx/cjs/api').register();
const { installTolerantDom } = require('../../src/lib/tolerant-dom.ts');

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://example.test/' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
const React = require('react');
const { createRoot } = require('react-dom/client');
const h = React.createElement;

/** What browser translation does: every text node is swapped for a <font> element holding new text. */
function translate(root) {
  const walker = document.createTreeWalker(root, 4);
  const texts = [];
  while (walker.nextNode()) texts.push(walker.currentNode);
  for (const t of texts) {
    const font = document.createElement('font');
    font.textContent = `~${t.data}`;
    t.parentNode.replaceChild(font, t);
  }
}

/** Renders `before`, lets the page be translated, renders `after`. -> { error, text } */
async function rerenderAfterTranslation(before, after) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let error = null;
  const root = createRoot(host, { onUncaughtError: (e) => { error = e; } });
  await React.act(async () => root.render(before));
  translate(host);
  try { await React.act(async () => root.render(after)); } catch (e) { error = e; }
  return { error, text: host.textContent };
}

const removal = () => [h('p', null, 'Winner', ' 2026', h('b', null, 'Best Musical')), h('p', null, 'Winner', null, h('b', null, 'Best Musical'))];
const insertion = () => [h('p', null, null, 'Tony winners'), h('p', null, h('i', null, 'New'), 'Tony winners')];

// Order matters: the guard patches Node.prototype for the rest of the file.
test('without the guard, both cases crash React', async () => {
  for (const make of [removal, insertion]) {
    const { error } = await rerenderAfterTranslation(...make());
    assert.equal(error && error.name, 'NotFoundError', make.name);
  }
});

test('with the guard, React carries on and keeps the new content', async () => {
  assert.equal(installTolerantDom(dom.window), true);
  assert.equal(installTolerantDom(dom.window), false, 'a second install does nothing');
  const gone = await rerenderAfterTranslation(...removal());
  assert.equal(gone.error, null);
  assert.match(gone.text, /Best Musical/);
  const added = await rerenderAfterTranslation(...insertion());
  assert.equal(added.error, null);
  assert.match(added.text, /New/);
});

test('ordinary DOM calls behave as before, and real misuse still throws', () => {
  const p = document.createElement('p');
  const a = p.appendChild(document.createElement('a'));
  const b = p.insertBefore(document.createElement('b'), a);
  assert.deepEqual([...p.children], [b, a]);
  assert.equal(p.removeChild(a), a);
  assert.equal(a.parentNode, null);
  assert.throws(() => p.removeChild(null));
  assert.throws(() => b.insertBefore(p, null), { name: 'HierarchyRequestError' });
});

test('content lands before a marker that was wrapped in a new element', () => {
  const p = document.createElement('p');
  const marker = document.createElement('b');
  const wrapper = document.createElement('font');
  wrapper.appendChild(marker);
  p.appendChild(wrapper);
  const added = p.insertBefore(document.createElement('i'), marker);
  assert.deepEqual([...p.children], [added, wrapper]);
});

test('Next loads the guard before the page starts', () => {
  const src = fs.readFileSync(new URL('../../src/instrumentation-client.ts', import.meta.url), 'utf8');
  assert.match(src, /installTolerantDom\(\)/);
});
