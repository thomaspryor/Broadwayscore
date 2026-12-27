/**
 * A small in-memory limit for public API routes: per caller and for everyone
 * together, per server instance. It takes the edge off a flood before the
 * route spends anything shared (an outside API's allowance, a token); it is
 * not an exact count across instances.
 */
export function createRequestLimit(opts: { perCaller: number; total: number; windowMs: number }) {
  let windowEnds = 0;
  let all = 0;
  let callers = new Map<string, number>();
  return {
    /** Counts this request. False when the caller, or everyone together, is over the limit. */
    allow(caller: string, now: number = Date.now()): boolean {
      if (now >= windowEnds) {
        windowEnds = now + opts.windowMs;
        all = 0;
        callers = new Map();
      }
      const mine = callers.get(caller) ?? 0;
      if (mine >= opts.perCaller || all >= opts.total) return false;
      callers.set(caller, mine + 1);
      all += 1;
      return true;
    },
  };
}

/** The visitor's address as Vercel reports it (it sets this header itself). */
export function callerIp(headers: Headers): string {
  return headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
}
