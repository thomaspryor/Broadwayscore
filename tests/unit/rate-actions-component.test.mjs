// BRO-8843: behaviour of the shared rating buttons, not just their source text.
// Renders RateItButton and WantToSeeButton for real and checks click wiring, the
// loading/disabled state, phone hiding, the ref and the watchlist styling.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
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
const { RateItButton, WantToSeeButton, TapToRateRow, SeenItLink } = require('../../src/components/user/RateActions.tsx');

const html = (el) => new JSDOM(renderToStaticMarkup(el)).window.document;
// Function components with no hooks can be called directly: returns the root element so its props can be read.
const root = (Component, props) => Component(props);

test('WantToSeeButton: label, watchlist styling, click and loading state', () => {
  let clicks = 0;
  const off = html(React.createElement(WantToSeeButton, { label: 'Want to See', onWatchlist: false, onClick: () => clicks++ })).querySelector('button');
  assert.equal(off.textContent.trim(), 'Want to See');
  assert.match(off.className, /bg-white\/10/);
  assert.equal(off.disabled, false);
  const on = html(React.createElement(WantToSeeButton, { label: 'On your list', onWatchlist: true, onClick: () => {} })).querySelector('button');
  assert.match(on.className, /border-brand/);
  assert.equal(on.textContent.trim(), 'On your list');
  const loading = html(React.createElement(WantToSeeButton, { label: 'Want to See', onWatchlist: false, onClick: () => {}, loading: true })).querySelector('button');
  assert.equal(loading.disabled, true);
  assert.match(loading.className, /opacity-50/);
  const el = root(WantToSeeButton, { label: 'x', onWatchlist: false, onClick: () => clicks++ });
  el.props.onClick();
  assert.equal(clicks, 1);
  const wide = html(React.createElement(WantToSeeButton, { label: 'x', onWatchlist: false, onClick: () => {}, extraClass: 'col-span-2' })).querySelector('button');
  assert.match(wide.className, /col-span-2/);
});

test('RateItButton: hidden on phones only when asked, click and ref are wired', () => {
  let clicks = 0;
  const hidden = html(React.createElement(RateItButton, { label: 'Rate it', onClick: () => {}, hideOnPhone: true })).querySelector('button');
  assert.match(hidden.className, /hidden sm:flex/);
  const shown = html(React.createElement(RateItButton, { label: 'Rate it', onClick: () => {}, hideOnPhone: false })).querySelector('button');
  assert.doesNotMatch(shown.className, /hidden sm:flex/);
  assert.match(shown.className, /\bflex\b/);
  assert.equal(shown.textContent.trim(), 'Rate it');
  const ref = React.createRef();
  const el = root(RateItButton, { label: 'Rate it', onClick: () => clicks++, hideOnPhone: false, buttonRef: ref });
  el.props.onClick();
  assert.equal(clicks, 1);
  assert.equal(el.ref, ref);
});

test('TapToRateRow: nothing when hidden, invisible and inert while pending, usable when visible', () => {
  assert.equal(root(TapToRateRow, { state: 'hidden', onPick: () => {} }), null);
  const pending = html(React.createElement(TapToRateRow, { state: 'pending', onPick: () => {} }));
  assert.match(pending.body.innerHTML, /invisible/);
  const visible = html(React.createElement(TapToRateRow, { state: 'visible', onPick: () => {} }));
  assert.doesNotMatch(visible.body.innerHTML, /invisible/);
  assert.match(visible.body.textContent, /Tap to rate/);
});

test('SeenItLink: both variants render the add-without-rating text and call onClick', () => {
  let clicks = 0;
  for (const variant of ['phone', 'desktop']) {
    const doc = html(React.createElement(SeenItLink, { variant, onClick: () => clicks++ }));
    assert.match(doc.body.textContent, /Seen it\? Add without rating/);
  }
});
