'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { scrollArrowState, SCROLL_ARROW_GRACE_MS } from '@/lib/scroll-row-arrow';

/**
 * Horizontal poster row with prev/next arrows for mouse users.
 *
 * The rows hide their scrollbar (`scrollbar-hide`), so on desktop nothing
 * signals that they scroll. The arrows show from `sm` up (touch phones swipe)
 * and each one appears only while there is more to scroll in that direction.
 * Right after a tap, an arrow that has run out of row goes invisible but keeps catching
 * taps for a moment, so a fast extra tap does not open the poster beneath it
 * (BRO-6843).
 */
export default function ScrollRow({
  children,
  className = 'flex gap-3 overflow-x-auto pb-3 -mx-4 px-4 sm:mx-0 sm:px-0 scrollbar-hide',
  ...trackProps
}: {
  children: React.ReactNode;
  /** Classes for the scrolling track itself. */
  className?: string;
} & Omit<React.HTMLAttributes<HTMLDivElement>, 'className' | 'children'>) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  // Which arrow was tapped last, kept for SCROLL_ARROW_GRACE_MS (see scrollArrowState).
  const [recentTap, setRecentTap] = useState<1 | -1 | null>(null);
  const recentTapRef = useRef<1 | -1 | null>(null);
  const graceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leftBtn = useRef<HTMLButtonElement>(null);
  const rightBtn = useRef<HTMLButtonElement>(null);
  const armGrace = useCallback((dir: 1 | -1) => {
    recentTapRef.current = dir;
    setRecentTap(dir);
    if (graceTimer.current) clearTimeout(graceTimer.current);
    graceTimer.current = setTimeout(() => {
      // An absorbing arrow turns disabled when the window closes, which would
      // drop a keyboard user's focus to the top of the page. Hand focus to
      // the other arrow first (it can scroll back the way they came).
      // Keyboard focus only (:focus-visible): a mouse click also focuses the
      // button, and moving that would make a later Enter scroll backwards.
      // If the row shrank and the other arrow is gone too, use the first poster.
      const [mine, other] = dir === 1 ? [rightBtn.current, leftBtn.current] : [leftBtn.current, rightBtn.current];
      if (mine && document.activeElement === mine && mine.dataset.state === 'absorbing' && mine.matches(':focus-visible')) {
        const target = other?.dataset.state === 'shown' ? other : trackRef.current?.querySelector<HTMLElement>('a[href], button:not([disabled])');
        target?.focus();
      }
      recentTapRef.current = null;
      setRecentTap(null);
    }, SCROLL_ARROW_GRACE_MS);
  }, []);
  useEffect(() => () => { if (graceTimer.current) clearTimeout(graceTimer.current); }, []);

  const update = useCallback(() => {
    const el = trackRef.current;
    if (!el) return;
    setCanLeft(el.scrollLeft > 4);
    setCanRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
    // Keep the grace window open while a tapped scroll is still moving, so
    // it counts from when the row stops, not from the tap (a long smooth
    // scroll could otherwise outlast it).
    if (recentTapRef.current) armGrace(recentTapRef.current);
  }, [armGrace]);

  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    update();
    el.addEventListener('scroll', update, { passive: true });
    // Observe the track (viewport changes) and each child (a filtered or
    // lazily sized row changes scrollWidth without resizing the track).
    // Old iOS Safari has no ResizeObserver (Sentry BRO-9527): scroll-only then.
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    if (ro) {
      ro.observe(el);
      Array.from(el.children).forEach((c) => ro.observe(c));
    }
    return () => {
      el.removeEventListener('scroll', update);
      ro?.disconnect();
    };
  }, [update, children]);

  const scrollByPage = (dir: 1 | -1) => {
    armGrace(dir);
    const el = trackRef.current;
    if (!el) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollBy({ left: dir * el.clientWidth * 0.8, behavior: reduce ? 'auto' : 'smooth' });
  };

  // Props for one arrow. 'absorbing' stays enabled so an extra tap lands on
  // it (and re-arms the window) instead of the poster underneath; it is
  // transparent and out of the tab order. It keeps no aria-hidden: it can
  // still hold focus (a keyboard user just pressed it), and a focused
  // aria-hidden element is an a11y error. Only 'hidden' (disabled) is hidden.
  const arrowProps = (canScroll: boolean, dir: 1 | -1) => {
    const state = scrollArrowState({ canScroll, recentlyTapped: recentTap === dir });
    return {
      state,
      disabled: state === 'hidden',
      tabIndex: state === 'shown' ? 0 : -1,
      'aria-hidden': state === 'hidden' ? true : undefined,
      // Announced as unavailable while it only swallows taps.
      'aria-disabled': state === 'absorbing' ? true : undefined,
      onClick: () => (state === 'shown' ? scrollByPage(dir) : armGrace(dir)),
      stateClass: state === 'shown' ? '' : state === 'absorbing' ? 'opacity-0 cursor-default' : 'invisible',
    };
  };
  const left = arrowProps(canLeft, -1);
  const right = arrowProps(canRight, 1);

  const arrowBase =
    'hidden sm:flex absolute top-24 -translate-y-1/2 z-10 h-9 w-9 items-center justify-center rounded-full border border-white/15 bg-surface-elevated/95 text-white shadow-lg transition-colors hover:bg-surface-overlay focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand';

  return (
    <div className="relative">
      <div ref={trackRef} className={className} {...trackProps}>
        {children}
      </div>
      {/* Always mounted (hidden via invisible+disabled); focus is handed to the other arrow before one hides (see armGrace). */}
      <button type="button" aria-label="Scroll left" disabled={left.disabled} tabIndex={left.tabIndex} ref={leftBtn} aria-hidden={left['aria-hidden']} aria-disabled={left['aria-disabled']} data-state={left.state} onClick={left.onClick} className={`${arrowBase} left-1 ${left.stateClass}`}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
      </button>
      <button type="button" aria-label="Scroll right" disabled={right.disabled} tabIndex={right.tabIndex} ref={rightBtn} aria-hidden={right['aria-hidden']} aria-disabled={right['aria-disabled']} data-state={right.state} onClick={right.onClick} className={`${arrowBase} right-1 ${right.stateClass}`}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
      </button>
    </div>
  );
}
