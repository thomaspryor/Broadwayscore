/**
 * BRO-9255: Google Analytics' gtag.js loads on the visitor's first interaction.
 * Requires the real helper (CLAUDE.md rule 15).
 *
 * Run: npx tsx --test tests/unit/first-interaction.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onFirstInteraction, FIRST_INTERACTION_EVENTS } from '../../src/lib/analytics/first-interaction';

function fakeTarget() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    listeners,
    addEventListener(ev: string, fn: () => void) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(fn);
    },
    removeEventListener(ev: string, fn: () => void) {
      listeners.get(ev)?.delete(fn);
    },
    fire(ev: string) {
      for (const fn of [...(listeners.get(ev) ?? [])]) fn();
    },
    count() {
      return [...listeners.values()].reduce((n, s) => n + s.size, 0);
    },
  };
}

test('does nothing until the visitor interacts', () => {
  const t = fakeTarget();
  let calls = 0;
  onFirstInteraction(() => { calls++; }, t as unknown as Window);
  assert.equal(calls, 0);
  assert.equal(t.count(), FIRST_INTERACTION_EVENTS.length);
});

for (const ev of FIRST_INTERACTION_EVENTS) {
  test(`runs once on ${ev}, then removes every listener`, () => {
    const t = fakeTarget();
    let calls = 0;
    onFirstInteraction(() => { calls++; }, t as unknown as Window);
    t.fire(ev);
    t.fire('pointerdown');
    t.fire('scroll');
    assert.equal(calls, 1);
    assert.equal(t.count(), 0);
  });
}

test('cleanup before any interaction removes listeners and never runs', () => {
  const t = fakeTarget();
  let calls = 0;
  const cleanup = onFirstInteraction(() => { calls++; }, t as unknown as Window);
  cleanup();
  t.fire('pointerdown');
  assert.equal(calls, 0);
  assert.equal(t.count(), 0);
});

test('a throwing callback does not escape', () => {
  const t = fakeTarget();
  onFirstInteraction(() => { throw new Error('boom'); }, t as unknown as Window);
  assert.doesNotThrow(() => t.fire('keydown'));
});
