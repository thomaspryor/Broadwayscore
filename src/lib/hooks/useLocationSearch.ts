'use client';

import { useSyncExternalStore } from 'react';

// window.location.search as React state, without useSearchParams().
//
// On a static export useSearchParams() bails its nearest Suspense boundary
// out to client-side rendering, so the prerendered HTML ships an empty hole
// (BRO-4597 show hero, BRO-4600 home + market grids). The server snapshot is
// '' (no filters), so the HTML carries the default grid; React re-renders
// with the real query right after hydration.
//
// URL writes that this hook must see go through replaceLocationSearch().

const CHANGE_EVENT = 'bsc:location-search';

function subscribe(onChange: () => void) {
  window.addEventListener('popstate', onChange);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

const getSnapshot = () => window.location.search;
const getServerSnapshot = () => '';

export function useLocationSearch(): string {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/** True when `url` (relative or absolute) resolves to exactly `currentHref`. */
export function isSameLocation(url: string, currentHref: string): boolean {
  try {
    return new URL(url, currentHref).href === currentHref;
  } catch {
    return false;
  }
}

// Browsers throw a SecurityError past 100 replaceState calls per 10s
// (BRO-8963: dragging the year-range slider on iPhone Safari). Stay well under
// that: writes beyond MAX_WRITES per WINDOW_MS are coalesced into one trailing
// write of the latest URL, so the address bar still ends on the final value.
export const REPLACE_WINDOW_MS = 10_000;
export const REPLACE_MAX_WRITES = 40;
const writeTimes: number[] = [];
let pendingUrl: string | null = null;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;

/** Test hook: forget the rate-limit history and any queued trailing write. */
export function resetReplaceLocationSearchLimiter() {
  writeTimes.length = 0;
  pendingUrl = null;
  if (pendingTimer) clearTimeout(pendingTimer);
  pendingTimer = null;
}

function samePath(url: string, currentHref: string): boolean {
  try {
    return new URL(url, currentHref).pathname === new URL(currentHref).pathname;
  } catch {
    return false;
  }
}

if (typeof window !== 'undefined') {
  // Back/forward restores its own URL: a queued write must not overwrite it.
  window.addEventListener('popstate', () => {
    pendingUrl = null;
    if (pendingTimer) clearTimeout(pendingTimer);
    pendingTimer = null;
  });
}

function writeNow(url: string) {
  if (isSameLocation(url, window.location.href)) return;
  writeTimes.push(Date.now());
  try {
    window.history.replaceState({}, '', url);
  } catch {
    return; // SecurityError from the browser cap: drop, never crash the page.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/**
 * Replace the current URL (no navigation) and notify useLocationSearch().
 * Pass a fresh state object: Next's patched replaceState skips its router sync
 * when the state already carries its __NA marker, and a stale router URL lets
 * Next's HistoryUpdater rewrite this change away later.
 */
export function replaceLocationSearch(url: string) {
  const now = Date.now();
  while (writeTimes.length && now - writeTimes[0] >= REPLACE_WINDOW_MS) writeTimes.shift();
  if (writeTimes.length >= REPLACE_MAX_WRITES) {
    pendingUrl = url;
    if (!pendingTimer) {
      const wait = Math.max(0, REPLACE_WINDOW_MS - (now - writeTimes[0])) + 5;
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        const u = pendingUrl;
        pendingUrl = null;
        // Drop the write if the user left that page meanwhile (link tap or Back):
        // it would rewrite the new page's URL back to the old one.
        if (u !== null && samePath(u, window.location.href)) replaceLocationSearch(u);
      }, wait);
    }
    return;
  }
  pendingUrl = null;
  writeNow(url);
}
