// The only place in src/ allowed to call window.history.replaceState.
// Browsers throw SecurityError after 100 calls per 10s (Sentry 7834294498,
// BRO-7724/8962/8971). Two guards: skip writes that would not change the
// address bar, and cap writes per window; past the cap the newest URL is
// held and written once the window frees up (no throw, last write wins).

export const SAFE_REPLACE_WINDOW_MS = 10_000;
// Each app write costs the browser TWO replaceState calls: Next's patched replaceState writes,
// then its HistoryUpdater writes the same URL again (measured in Chromium, BRO-8971). Next's
// second write is outside any try/catch here, so it is the one that throws. 40 app writes =
// 80 browser calls, under the cap of 100 with room for navigation. BRO-8963's cap of 80 app
// writes was 160 browser calls, which is why the error kept coming back.
export const NEXT_CALLS_PER_WRITE = 2;
export const BROWSER_REPLACE_CAP = 100;
export const SAFE_REPLACE_MAX_WRITES = 40;
const WINDOW_MS = SAFE_REPLACE_WINDOW_MS;
const MAX_WRITES = SAFE_REPLACE_MAX_WRITES;

let stamps: number[] = [];
let pending: { url: string; state: unknown; from: string } | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function sameLocation(url: string, currentHref: string): boolean {
  try {
    return new URL(url, currentHref).href === currentHref;
  } catch {
    return false;
  }
}

let popstateHooked = false;

// Back/forward restores its own URL: a held write must not overwrite it (BRO-8963).
// Hooked lazily, the first time a write is held, so importing this module has no side effects.
function hookPopstate() {
  if (popstateHooked || typeof window.addEventListener !== 'function') return;
  popstateHooked = true;
  window.addEventListener('popstate', () => {
    pending = null;
    if (timer) clearTimeout(timer);
    timer = null;
  });
}

function prune(now: number) {
  stamps = stamps.filter((t) => now - t < WINDOW_MS);
}

// useLocationSearch() listens for this: a deferred write must wake its subscribers.
export const LOCATION_SEARCH_CHANGE_EVENT = 'bsc:location-search';
const CHANGE_EVENT = LOCATION_SEARCH_CHANGE_EVENT;

function write(url: string, state: unknown, now: number): boolean {
  stamps.push(now);
  try {
    window.history.replaceState(state, '', url);
    return true;
  } catch {
    /* SecurityError or old browser: the address bar is cosmetic, never crash the page */
    return false;
  }
}

function flush() {
  timer = null;
  if (!pending) return;
  const now = Date.now();
  prune(now);
  if (stamps.length >= MAX_WRITES) {
    timer = setTimeout(flush, WINDOW_MS - (now - stamps[0]) + 1);
    return;
  }
  const { url, state, from } = pending;
  pending = null;
  // No write lands while one is held, so the address bar must still be where it was when
  // this was held. If not, the user navigated (push, back/forward): do not rewrite that entry.
  if (from !== window.location.href) return;
  if (!sameLocation(url, window.location.href) && write(url, state, now)) {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
}

/** Returns true when the URL was written now, false when skipped or deferred. */
export function safeReplaceState(
  url: string,
  state: unknown = {},
  opts: { immediate?: boolean } = {},
): boolean {
  if (typeof window === 'undefined') return false;
  // Credential cleanup (?invite=, ?signin=) must not wait: write now even past the cap.
  if (opts.immediate) {
    if (sameLocation(url, window.location.href)) return false;
    return write(url, state, Date.now());
  }
  if (sameLocation(url, window.location.href)) {
    pending = null;
    return false;
  }
  const now = Date.now();
  prune(now);
  if (stamps.length >= MAX_WRITES) {
    pending = { url, state, from: window.location.href };
    hookPopstate();
    if (!timer) timer = setTimeout(flush, WINDOW_MS - (now - stamps[0]) + 1);
    return false;
  }
  pending = null;
  return write(url, state, now);
}

/** Test hook. */
export function _resetSafeReplaceState() {
  popstateHooked = false;
  stamps = [];
  pending = null;
  if (timer) clearTimeout(timer);
  timer = null;
}
