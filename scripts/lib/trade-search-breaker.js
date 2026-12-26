// BRO-9021: per-route pacing, circuit breaker and miss cache for trade-search.js.
// Pure decision functions so they can be tested with require() (CLAUDE.md §15).
//
// A route that answers HTTP 429 `threshold` times in a row is "open": it is not
// called again for the rest of the run. Any other outcome resets the streak.

const DEFAULT_THRESHOLD = 2;
const DEFAULT_GAP_MS = 1000;

const is429 = (err) => /\bHTTP 429\b/.test(String(err && err.message ? err.message : err || ''));

const newRouteState = () => ({ consecutive429: 0, open: false, lastCallAt: null });

/**
 * Pure transition. outcome: 'ok' | 'miss' | '429' | 'error'.
 * Returns a new state; never mutates the input.
 */
function routeBreaker(state, outcome, { threshold = DEFAULT_THRESHOLD } = {}) {
  const s = state || newRouteState();
  if (s.open) return { ...s };
  if (outcome === '429') {
    const consecutive429 = s.consecutive429 + 1;
    return { ...s, consecutive429, open: consecutive429 >= threshold };
  }
  return { ...s, consecutive429: 0 };
}

/** Milliseconds to wait before the next call to a route (0 when none is due). */
function paceDelay(state, now, { gapMs = DEFAULT_GAP_MS } = {}) {
  if (!state || state.lastCallAt == null) return 0;
  return Math.max(0, state.lastCallAt + gapMs - now);
}

/** Classify a settled route call for routeBreaker. */
function classifyOutcome(err, articles) {
  if (err) return is429(err) ? '429' : 'error';
  return Array.isArray(articles) && articles.length > 0 ? 'ok' : 'miss';
}

/**
 * Stateful wrapper used by searchTrade across a whole run. Holds per-route state
 * and a miss cache keyed route|title (a route that already returned nothing for a
 * title is not asked again).
 */
function createRunBreaker({ threshold = DEFAULT_THRESHOLD, gapMs = DEFAULT_GAP_MS, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const states = new Map();
  const misses = new Set();
  const st = (name) => states.get(name) || newRouteState();
  return {
    isOpen: (name) => st(name).open,
    cachedMiss: (name, title) => misses.has(`${name}|${title}`),
    // Reserve the next slot synchronously so concurrent callers queue instead of waking together.
    async pace(name) {
      const t = now();
      const wait = paceDelay(st(name), t, { gapMs });
      states.set(name, { ...st(name), lastCallAt: t + wait });
      if (wait > 0) await sleep(wait);
    },
    // Wrap a route's `get` so EVERY request is paced and counted, including ones the
    // route swallows (Broadway Journal / ArtsBeat catch per-article errors).
    wrapGet(name, get) {
      const seen = { n429: 0, errors: 0 };
      const wrapped = async (...args) => {
        if (st(name).open) throw new Error(`HTTP 429 circuit open for ${name}`);
        await this.pace(name);
        try { return await get(...args); } catch (e) {
          seen.errors++;
          if (is429(e)) {
            seen.n429++;
            states.set(name, { ...routeBreaker(st(name), '429', { threshold }), lastCallAt: st(name).lastCallAt });
          }
          throw e;
        }
      };
      return { get: wrapped, seen };
    },
    // Call after the route settles. 429s were already counted per request by wrapGet;
    // here a clean call resets the streak and a clean empty call is cached as a miss.
    settle(name, title, err, articles, seen) {
      // A route that threw a 429 itself (not through wrapGet) still counts once.
      if (err && seen.n429 === 0 && is429(err)) {
        seen.n429++; seen.errors++;
        states.set(name, { ...routeBreaker(st(name), '429', { threshold }), lastCallAt: st(name).lastCallAt });
      } else if (err && seen.errors === 0) seen.errors++;
      const clean = !err && seen.errors === 0;
      if (clean) {
        states.set(name, { ...routeBreaker(st(name), articles && articles.length ? 'ok' : 'miss', { threshold }), lastCallAt: st(name).lastCallAt });
        if (!articles || articles.length === 0) misses.add(`${name}|${title}`);
      }
      return clean ? (articles && articles.length ? 'ok' : 'miss') : (seen.n429 ? '429' : 'error');
    },
    snapshot: () => Object.fromEntries(states),
  };
}

module.exports = { routeBreaker, paceDelay, classifyOutcome, createRunBreaker, is429, newRouteState, DEFAULT_THRESHOLD, DEFAULT_GAP_MS };
