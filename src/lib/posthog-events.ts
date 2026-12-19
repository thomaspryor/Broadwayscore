// Funnel events into PostHog (SDK capture). PostHog is the only event sink:
// Vercel Web Analytics was removed in BRO-8705 (owner cost decision; it had no
// query API and duplicated these events). Mirrors the best-effort SDK pattern in
// promo-tracking.ts / TicketLink.tsx (same project).
// See memory/feedback_analytics_real_users_lens.md.

export function captureEvent(
  event: string,
  properties: Record<string, unknown> = {},
): void {
  if (typeof window === 'undefined') return;
  try {
    (window as unknown as {
      posthog?: { capture?: (e: string, p?: Record<string, unknown>) => void };
    }).posthog?.capture?.(event, properties);
  } catch {
    // tracking is never critical — never throw into a render/submit path
  }
}

/**
 * PostHog loads on idle (AnalyticsWrapper, ~1.5s after hydration), so an event
 * fired on mount would find no window.posthog and vanish. Wait for it, briefly;
 * give up quietly if it never arrives (ad blockers).
 */
export function whenPostHogReady(fn: () => void, timeoutMs = 8000, everyMs = 250): void {
  if (typeof window === 'undefined') return;
  const ready = () => typeof (window as unknown as { posthog?: { capture?: unknown } }).posthog?.capture === 'function';
  if (ready()) { fn(); return; }
  const started = Date.now();
  const id = setInterval(() => {
    if (ready()) { clearInterval(id); fn(); }
    else if (Date.now() - started > timeoutMs) clearInterval(id);
  }, everyMs);
}

/** captureEvent for events that can fire before PostHog has loaded (on mount). */
export function captureEventWhenReady(event: string, properties: Record<string, unknown> = {}): void {
  whenPostHogReady(() => captureEvent(event, properties));
}
