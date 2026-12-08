// Score-rail review card (2026-12-07, ship-check): the two-line quote clamp
// must stay usable without a mouse and without JavaScript. The toggle test
// mounts the shipped card in jsdom (no layout, so overflow is faked).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const src = readFileSync(new URL('../../src/components/ReviewsList.tsx', import.meta.url), 'utf8');
const clamp = src.slice(src.indexOf('function ClampedQuote('), src.indexOf('const ReviewCard = memo('));

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true });
const saved = {};
for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT']) saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
const unregister = require('tsx/cjs/api').register();
const React = require('react');
globalThis.React = React;
const { createRoot } = require('react-dom/client');
const { act } = React;
const ReviewsList = require('../../src/components/ReviewsList.tsx').default;
after(() => {
  unregister();
  dom.window.close();
  for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
});

test('a clamped quote has one toggle that keeps focus and flips more/less', async () => {
  // Fake an overflowing paragraph while it is clamped.
  const P = dom.window.HTMLParagraphElement.prototype;
  Object.defineProperty(P, 'scrollHeight', { configurable: true, get() { return this.classList.contains('line-clamp-3') ? 80 : 40; } });
  Object.defineProperty(P, 'clientHeight', { configurable: true, get() { return 40; } });
  const review = { outletId: 'o', outlet: 'Test Outlet', criticName: 'Test Critic', url: null, publishDate: '2025-11-07', reviewScore: 80, quote: 'A long quote.' };
  const root = createRoot(document.getElementById('root'));
  await act(async () => { root.render(React.createElement(ReviewsList, { reviews: [review] })); });
  const q = () => document.querySelector('[data-testid="review-quote"]');
  let btn = document.querySelector('[data-testid="review-quote-toggle"]');
  assert.ok(btn, 'overflowing quote shows a toggle');
  assert.equal(btn.textContent, 'more of this quote');
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
  assert.ok(q().classList.contains('line-clamp-3'));
  assert.ok(q().classList.contains('quote-fade'));
  assert.ok(!q().contains(btn), 'toggle sits outside the faded paragraph');
  btn.focus();
  await act(async () => { btn.click(); });
  const same = document.querySelector('[data-testid="review-quote-toggle"]');
  assert.equal(same, btn, 'the same element, so focus is not lost');
  assert.equal(document.activeElement, btn);
  assert.equal(btn.getAttribute('aria-expanded'), 'true');
  assert.equal(btn.textContent, 'less of this quote');
  assert.ok(!q().classList.contains('line-clamp-3'));
  await act(async () => { btn.click(); });
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
  assert.ok(q().classList.contains('line-clamp-3'));
  await act(async () => { root.unmount(); });
  delete P.scrollHeight; delete P.clientHeight;
});
test('focus landing on a clipped link opens the quote', () => {
  assert.match(clamp, /onFocusCapture=/);
});
test('selecting text does not toggle the quote', () => {
  assert.match(clamp, /getSelection\(\)/);
});
test('without JavaScript quotes are shown whole', () => {
  assert.match(src, /<noscript hidden.*review-quote.*line-clamp:unset/);
});
