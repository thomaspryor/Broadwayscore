/**
 * Run `cb` once, the first time the visitor taps, clicks, types or scrolls
 * (BRO-9255). Google Analytics' gtag.js waits on this: starting it right after
 * load cost phones ~300-450 ms of blocked main thread and kept mobile
 * Lighthouse in the 80s. The tiny gtag()/dataLayer stub still runs at load, so
 * events fired earlier queue and send once gtag.js arrives. Visits where
 * nobody touches the page are not sent to GA (PostHog still records them).
 *
 * Returns a cleanup that removes the listeners if `cb` has not run yet.
 */
export const FIRST_INTERACTION_EVENTS = ['pointerdown', 'keydown', 'touchstart', 'scroll', 'wheel'] as const;

export function onFirstInteraction(
  cb: () => void,
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window,
): () => void {
  let done = false;
  const opts: AddEventListenerOptions = { passive: true, capture: true };
  const remove = () => {
    for (const ev of FIRST_INTERACTION_EVENTS) target.removeEventListener(ev, handler, opts);
  };
  function handler() {
    if (done) return;
    done = true;
    remove();
    try { cb(); } catch { /* analytics must never break the page */ }
  }
  for (const ev of FIRST_INTERACTION_EVENTS) target.addEventListener(ev, handler, opts);
  return () => { if (!done) { done = true; remove(); } };
}
