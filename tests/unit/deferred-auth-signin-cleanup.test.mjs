// BRO-8971: takeSignInParam strips ?signin=1 through safeReplaceState, and a failed strip must not
// report a sign-in source (the modal would open with signin=1 still in the URL and reopen on reload).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('tsx/cjs/api').register();
const { JSDOM } = require('jsdom');

function load(url) {
  const dom = new JSDOM('', { url });
  globalThis.window = dom.window;
  const { _resetSafeReplaceState } = require('../../src/lib/safe-replace-state.ts');
  _resetSafeReplaceState();
  const { takeSignInParam } = require('../../src/lib/deferred-auth.ts');
  return { dom, takeSignInParam };
}

test('signin=1 is stripped, other params kept, source returned', () => {
  const { dom, takeSignInParam } = load('http://localhost/shows?signin=1&utm_source=newsletter#x');
  try {
    assert.equal(takeSignInParam(), 'email_newsletter');
    assert.equal(dom.window.location.search, '?utm_source=newsletter');
    assert.equal(dom.window.location.hash, '#x');
  } finally { delete globalThis.window; }
});

test('a failed strip returns null so no modal opens with signin=1 still in the URL', () => {
  const { dom, takeSignInParam } = load('http://localhost/?signin=1');
  dom.window.history.replaceState = () => {
    throw new dom.window.DOMException('Attempt to use history.replaceState() more than 100 times per 10 seconds', 'SecurityError');
  };
  try {
    assert.equal(takeSignInParam(), null);
  } finally { delete globalThis.window; }
});

test('no signin param: null, URL untouched', () => {
  const { dom, takeSignInParam } = load('http://localhost/?a=1');
  try {
    assert.equal(takeSignInParam(), null);
    assert.equal(dom.window.location.search, '?a=1');
  } finally { delete globalThis.window; }
});
