/**
 * Puts our tracking URL on a ticket link at the moment somebody uses it.
 *
 * Pages render the seller's plain URL plus data-affiliate-platform (see
 * affiliateLink() in affiliate-utils.ts). One capture-phase listener on the
 * document swaps the tracking URL in on press, touch, Enter, right-click, drag
 * or click, so opening, middle-clicking, "open in new tab" and "copy link" all
 * still carry it.
 *
 * Why (BRO-9845): crawlers running real browsers read hrefs off the page and
 * open them without ever clicking. rel="nofollow" does not stop them. With the
 * tracking URL in the href, most clicks Impact recorded were theirs, which
 * dilutes earnings per click and risks a compliance review.
 * tests/unit/affiliate-anchor.test.mjs guards this.
 *
 * Accepted: a tap before this script has run opens the seller untracked. That
 * was measured as rare; closing it needs a second copy of the URL builder in an
 * inline script, which would drift from the first.
 */
import { buildAffiliateUrl, trackTicketClick } from './affiliate-utils';

const GESTURES = ['pointerdown', 'mousedown', 'touchstart', 'keydown', 'contextmenu', 'dragstart', 'click', 'auxclick'];

/** What we last wrote to each link, so a second press does not wrap our own URL. */
const armed = new WeakMap<HTMLAnchorElement, { plain: string; tracked: string }>();

function arm(e: Event) {
  // Only the keys that open the link or its menu: tabbing past it is not a click.
  if (e.type === 'keydown') {
    const { key, shiftKey } = e as KeyboardEvent;
    if (key !== 'Enter' && key !== 'ContextMenu' && !(key === 'F10' && shiftKey)) return;
  }
  // Dragging selected link text targets the text node, which has no closest().
  const el = (e.target as Element | null)?.closest ? (e.target as Element) : (e.target as Node | null)?.parentElement;
  const a = el?.closest<HTMLAnchorElement>('a[data-affiliate-platform], a[data-ticket-click]');
  const href = a?.getAttribute('href');
  if (!a || !href) return;
  if (a.dataset.affiliatePlatform) {
    const last = armed.get(a);
    // React may have re-rendered the link to another seller since the last press.
    const plain = last?.tracked === href ? last.plain : href;
    // Read now, not at render: PostHog has loaded, and the id always matches the
    // one the ticket_click beacon sends.
    const distinctId = window.posthog?.get_distinct_id?.();
    const { url: tracked } = buildAffiliateUrl(plain, a.dataset.affiliatePlatform, a.dataset.affiliatePage || '', {
      distinctId, abVariant: a.dataset.affiliateVariant,
    });
    armed.set(a, { plain, tracked });
    a.setAttribute('href', tracked);
  }
  // Server-rendered links opt in with event metadata. Client components keep
  // their own onClick handlers, so they must not also carry this attribute.
  // Arming, copying and opening the context menu are not completed clicks.
  if (a.dataset.ticketClick && (e.type === 'click' || (e.type === 'auxclick' && (e as MouseEvent).button === 1))) {
    try { trackTicketClick(JSON.parse(a.dataset.ticketClick)); } catch { /* optional telemetry */ }
  }
}

/** Idempotent per document (the same listener is never added twice). */
export function installAffiliateArming(doc: Document): void {
  for (const type of GESTURES) doc.addEventListener(type, arm, { capture: true, passive: true });
}
