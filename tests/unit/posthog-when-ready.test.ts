/**
 * BRO-8705: biz_page_view and csv_click_blocked moved off Vercel Analytics to
 * captureEventWhenReady, which waits for window.posthog. This pins the hard
 * cases: already loaded, loads late, never loads (gives up, no throw, no leak),
 * and server render (no window).
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { whenPostHogReady, captureEventWhenReady } from '../../src/lib/posthog-events';

type W = { posthog?: { capture?: (...a: unknown[]) => void } };
const g = globalThis as unknown as { window?: W };

function withWindow(w: W | undefined, fn: () => void) {
  const prev = g.window;
  if (w === undefined) delete g.window; else g.window = w;
  try { fn(); } finally { if (prev === undefined) delete g.window; else g.window = prev; }
}

test('runs at once when PostHog is already loaded', () => {
  const calls: unknown[][] = [];
  withWindow({ posthog: { capture: (...a) => calls.push(a) } }, () => {
    let ran = 0;
    whenPostHogReady(() => { ran++; });
    assert.equal(ran, 1);
  });
});

test('queues until PostHog loads late, then fires exactly once', () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'] });
  try {
    const w: W = {};
    withWindow(w, () => {
      let ran = 0;
      whenPostHogReady(() => { ran++; }, 8000, 250);
      mock.timers.tick(1000);
      assert.equal(ran, 0, 'must not fire before PostHog exists');
      w.posthog = { capture: () => {} };
      mock.timers.tick(250);
      assert.equal(ran, 1);
      mock.timers.tick(5000);
      assert.equal(ran, 1, 'interval must be cleared after firing');
    });
  } finally { mock.timers.reset(); }
});

test('gives up silently when PostHog never loads (blocked script)', () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'] });
  try {
    const w: W = {};
    withWindow(w, () => {
      let ran = 0;
      whenPostHogReady(() => { ran++; }, 8000, 250);
      mock.timers.tick(9000);
      w.posthog = { capture: () => {} };
      mock.timers.tick(5000);
      assert.equal(ran, 0, 'after the timeout the poll stops for good');
    });
  } finally { mock.timers.reset(); }
});

test('no window (server render) is a no-op', () => {
  withWindow(undefined, () => {
    let ran = 0;
    whenPostHogReady(() => { ran++; });
    assert.equal(ran, 0);
  });
});

test('captureEventWhenReady delivers the event name and properties to PostHog', () => {
  const calls: unknown[][] = [];
  withWindow({ posthog: { capture: (...a) => calls.push(a) } }, () => {
    captureEventWhenReady('biz_page_view', { page: '/biz' });
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'biz_page_view');
  assert.equal((calls[0][1] as Record<string, unknown>).page, '/biz');
});
