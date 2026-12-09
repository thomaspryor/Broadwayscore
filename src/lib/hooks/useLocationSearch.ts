'use client';

import { useSyncExternalStore } from 'react';
import {
  safeReplaceState,
  _resetSafeReplaceState,
  SAFE_REPLACE_WINDOW_MS,
  SAFE_REPLACE_MAX_WRITES,
  LOCATION_SEARCH_CHANGE_EVENT,
} from '../safe-replace-state';

// window.location.search as React state, without useSearchParams().
//
// On a static export useSearchParams() bails its nearest Suspense boundary
// out to client-side rendering, so the prerendered HTML ships an empty hole
// (BRO-4597 show hero, BRO-4600 home + market grids). The server snapshot is
// '' (no filters), so the HTML carries the default grid; React re-renders
// with the real query right after hydration.
//
// URL writes that this hook must see go through replaceLocationSearch().

const CHANGE_EVENT = LOCATION_SEARCH_CHANGE_EVENT;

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
// (BRO-7724, BRO-8963, BRO-8971). The cap is per page, shared by every caller,
// so the budget lives in one place: safeReplaceState(). Past it the newest URL
// is held and written once the window frees up (dropped on Back/navigation).
export const REPLACE_WINDOW_MS = SAFE_REPLACE_WINDOW_MS;
export const REPLACE_MAX_WRITES = SAFE_REPLACE_MAX_WRITES;

/** Test hook: forget the rate-limit history and any queued trailing write. */
export function resetReplaceLocationSearchLimiter() {
  _resetSafeReplaceState();
}

/**
 * Replace the current URL (no navigation) and notify useLocationSearch().
 * Pass a fresh state object: Next's patched replaceState skips its router sync
 * when the state already carries its __NA marker, and a stale router URL lets
 * Next's HistoryUpdater rewrite this change away later.
 */
export function replaceLocationSearch(url: string) {
  // Rate-capped by safeReplaceState; a write that would not change the address bar is skipped.
  // A held write dispatches CHANGE_EVENT itself when it lands.
  if (safeReplaceState(url, {})) window.dispatchEvent(new Event(CHANGE_EVENT));
}
