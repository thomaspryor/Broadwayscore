// BRO-10432 (owner, Dec 31 2026): desktop gets the five empty stars too, instead of a "Rate it" button.
// Renders the real row and checks what each width gets, and that no page pairs it with a Rate it button.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const unregister = require('tsx/cjs/api').register();
const React = require('react');
const previousReact = globalThis.React;
globalThis.React = React;
after(() => {
  unregister();
  if (previousReact === undefined) delete globalThis.React;
  else globalThis.React = previousReact;
});
const { renderToStaticMarkup } = require('react-dom/server');
const { JSDOM } = require('jsdom');
const { TapToRateRow } = require('../../src/components/user/RateActions.tsx');
const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

const row = (props) => new JSDOM(renderToStaticMarkup(React.createElement(TapToRateRow, { state: 'visible', onPick: () => {}, ...props })))
  .window.document.querySelector('[data-testid="star-row"]');
const has = (el, c) => el.classList.contains(c);

test('the row shows on desktop with five stars and its own label', () => {
  const el = row({});
  assert.ok(has(el, 'sm:flex') && !has(el, 'sm:hidden'), 'row is visible from sm up');
  assert.equal(el.querySelectorAll('button[aria-label$="star"], button[aria-label$="stars"]').length, 5);
  const [phone, desktop] = el.querySelectorAll('p');
  assert.equal(phone.textContent, 'Tap to rate');
  assert.ok(has(phone, 'sm:hidden'));
  assert.equal(desktop.textContent, 'Seen it? Rate it');
  assert.ok(has(desktop, 'hidden') && has(desktop, 'sm:block'));
});

test('the row steps aside on desktop while the inline editor is open, so there is one set of stars', () => {
  const el = row({ editorOpen: true });
  assert.ok(has(el, 'sm:hidden') && !has(el, 'sm:flex'));
  assert.match(read('src/components/show-page/ShowHeroRedesign.tsx'), /<TapToRateRow [^>]*editorOpen=\{ratePanelOpen\}/);
});

test('no page shows a first-time Rate it button beside the stars', () => {
  assert.match(read('src/components/show-page/ShowHeroRedesign.tsx'), /showRateButton && !showStarRow && \(\s*<RateItButton/);
  assert.doesNotMatch(read('src/app/diary-show/[id]/DiaryShowClient.tsx'), /<RateItButton/);
});
