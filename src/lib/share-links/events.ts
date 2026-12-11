/**
 * Analytics for private share links (plans, diary): sent to PostHog like the
 * rest of the funnel (src/lib/posthog-events.ts).
 * Never pass a token or user id: URLs are already scrubbed by
 * src/lib/analytics/redact-url.ts, and props must not reintroduce what that
 * removes.
 */
import { captureEvent, whenPostHogReady } from '@/lib/posthog-events';

export function trackShareEvent(name: string, props: Record<string, string | number | boolean>): void {
  whenPostHogReady(() => captureEvent(name, props));
}
