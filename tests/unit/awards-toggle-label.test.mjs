import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true });
const saved = Object.fromEntries(['window', 'document', 'navigator', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT', 'React', 'self'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, self: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
const unregister = require('tsx/cjs/api').register();
const React = require('react');
globalThis.React = React;
const { createRoot } = require('react-dom/client');
const { act } = React;
const AwardScoreCard = require('../../src/components/AwardScoreCard.tsx').default;
after(() => {
  unregister();
  dom.window.close();
  for (const [key, descriptor] of Object.entries(saved)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
  }
});

for (const kind of ['tony', 'olivier']) {
  test(`${kind} category label follows open and closed state`, async () => {
    const root = createRoot(document.getElementById('root'));
    const awards = { [kind]: { wins: ['Best Play'], nominatedFor: ['Best Play', 'Best Director'] } };
    const result = { displayScore: 50, badge: 'nominated', inProgress: false, breakdown: [] };
    try {
      await act(async () => root.render(React.createElement(AwardScoreCard, { showId: 'fixture', awards, result })));
      const button = document.querySelector('button[aria-controls]');
      assert.equal(button.getAttribute('aria-expanded'), 'true');
      assert.match(button.textContent, /Hide categories/);
      await act(async () => button.click());
      assert.equal(button.getAttribute('aria-expanded'), 'false');
      assert.match(button.textContent, /See all categories \(2\)/);
      await act(async () => button.click());
      assert.match(button.textContent, /Hide categories/);
    } finally { await act(async () => root.unmount()); }
  });
}

test('legacy awards category toggle also labels both states', () => {
  const source = readFileSync(new URL('../../src/components/AwardsCard.tsx', import.meta.url), 'utf8');
  assert.match(source, /expanded \? 'Hide categories' : `See all categories/);
});
