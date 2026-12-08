// BRO-8963 / Sentry 7834294511: replaceLocationSearch must stay under the
// browser cap of 100 history.replaceState calls per 10s (slider drag on iOS).
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<div></div>', { url: 'http://localhost/', pretendToBeVisual: true });
Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: dom.window });
Object.defineProperty(globalThis, 'Event', { configurable: true, writable: true, value: dom.window.Event });
require('ts-node').register({ transpileOnly: true, compilerOptions: { module: 'CommonJS', moduleResolution: 'node', jsx: 'react-jsx' } });
const m = require('../../src/lib/hooks/useLocationSearch.ts');

let calls = 0;
const real = dom.window.history.replaceState.bind(dom.window.history);
dom.window.history.replaceState = (...a) => {
  calls++;
  if (calls > 100) throw new dom.window.DOMException('Attempt to use history.replaceState() more than 100 times per 10 seconds', 'SecurityError');
  return real(...a);
};
after(() => { m.resetReplaceLocationSearchLimiter(); dom.window.close(); });

test('a 300-step drag never exceeds the browser cap and ends on the last URL', async () => {
  m.resetReplaceLocationSearchLimiter();
  calls = 0;
  for (let i = 1; i <= 300; i++) m.replaceLocationSearch(`/?dates=${1900 + (i % 120)}-2026&n=${i}`);
  assert.ok(calls <= m.REPLACE_MAX_WRITES, `immediate writes ${calls} > ${m.REPLACE_MAX_WRITES}`);
  assert.doesNotThrow(() => m.replaceLocationSearch('/?n=301'));
  m.resetReplaceLocationSearchLimiter();
});

test('queued trailing write lands the final URL', () => {
  m.resetReplaceLocationSearchLimiter();
  calls = 0;
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    for (let i = 1; i <= m.REPLACE_MAX_WRITES + 10; i++) m.replaceLocationSearch(`/?n=${i}`);
    assert.equal(dom.window.location.search, `?n=${m.REPLACE_MAX_WRITES}`);
    mock.timers.tick(m.REPLACE_WINDOW_MS + 50);
  } finally { mock.timers.reset(); }
  assert.equal(dom.window.location.search, `?n=${m.REPLACE_MAX_WRITES + 10}`);
});

test('queued write is dropped when the user navigated to another path', () => {
  m.resetReplaceLocationSearchLimiter();
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    for (let i = 1; i <= m.REPLACE_MAX_WRITES + 5; i++) m.replaceLocationSearch(`/?n=${i}`);
    real(null, '', '/other-page');
    mock.timers.tick(m.REPLACE_WINDOW_MS + 50);
  } finally { mock.timers.reset(); }
  assert.equal(dom.window.location.pathname, '/other-page');
  assert.equal(dom.window.location.search, '');
});

test('queued write is dropped on popstate (Back)', () => {
  m.resetReplaceLocationSearchLimiter();
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    real(null, '', '/');
    for (let i = 1; i <= m.REPLACE_MAX_WRITES + 5; i++) m.replaceLocationSearch(`/?n=${i}`);
    real(null, '', '/?restored=1');
    dom.window.dispatchEvent(new dom.window.Event('popstate'));
    mock.timers.tick(m.REPLACE_WINDOW_MS + 50);
  } finally { mock.timers.reset(); }
  assert.equal(dom.window.location.search, '?restored=1');
});

test('a SecurityError from the browser is swallowed', () => {
  m.resetReplaceLocationSearchLimiter();
  calls = 101;
  assert.doesNotThrow(() => m.replaceLocationSearch('/?x=1'));
});
