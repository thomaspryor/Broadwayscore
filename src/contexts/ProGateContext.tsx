'use client';

/**
 * ProGateContext - Context for managing email capture gate state
 * Phase 0: Monetization optionality
 *
 * Tracks:
 * - Whether user has submitted email
 * - Page view counts for gating
 * - Provides methods to trigger gate modal
 */

import { createContext, useContext, useState, useEffect, useCallback, useRef, ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { usePathname } from 'next/navigation';
import { captureEvent, captureEventWhenReady } from '@/lib/posthog-events';
import { gaEvent } from '@/lib/analytics/ga-event';
import { usePostHogFlag } from '@/lib/hooks';
import { type GateTrigger, type CapturedUserData } from '@/components/EmailCaptureModal';
import { emailCaptureConfig } from '@/config/email-capture';
import { isMoneyGateInView } from '@/lib/money-gate';
import {
  shouldSuppressPassiveGate,
  hasSeenEnoughPages,
  getMobileGateParams,
  buildGateAbVariant,
  isBlockingTrigger,
  isPassiveTrigger,
  dismissStartsCooldown,
  MOBILE_GATE_FLAG,
  POPUP_ACCOUNT_FLAG,
  passiveAskVariant,
  popupArmLabel,
  COPY_VERSION,
} from '@/lib/gate-logic';
import { isFormspreeSubscribed } from '@/hooks/useFormspreeSubscribed';
import { useCurrentMarket } from '@/hooks/useCurrentMarket';
import { useAuth } from '@/contexts/AuthContext';
import { isSupabaseConfigured } from '@/lib/supabase';
import { LazyChunkBoundary } from '@/components/ui/LazyChunk';

const EmailCaptureModal = dynamic(() => import('@/components/EmailCaptureModal'), { ssr: false });

const STORAGE_KEY = 'bsc_user_data';
const PAGE_VIEW_KEY = 'bsc_page_views';
const LAST_VISIT_KEY = 'bsc_last_visit';
const RECAPTURED_KEY = 'bsc_email_recaptured'; // Pre-fix modal submissions (Jan 29 – Mar 12, 2026) stored email locally only
// Passive-gate dismissal cooldown stamp (ms epoch). Written on dismiss of a
// passive modal (dismissStartsCooldown); read before firing any passive
// trigger. Without it, dismissal was React-state only and the same visitor was
// re-gated every visit (2,992 exit-intent impressions / 2,150 people, 87%
// mobile dismissal — 2026-07 audit).
const GATE_DISMISSED_KEY = 'bsc_gate_dismissed_at';
// Session-scoped page-view counter (sessionStorage — resets per tab), read by
// triggerGate to hold off any passive gate until the visitor has shown real
// engagement (emailCaptureConfig.minPageViewsForPassiveGate). See gate-logic.ts.
const SESSION_PAGEVIEWS_KEY = 'bsc_session_pageviews';

/** Extra analytics props stamped at fire time (A/B variant + demixed source). */
type GateFireMeta = { trigger_source?: string; ab_variant?: string };

/** Options for recordPageView. */
type RecordPageViewOptions = {
  /**
   * When false, the view is counted and tracked but never schedules the
   * page_view_limit modal. /biz passes false (BRO-4623 P1-15: no blocking
   * second-visit wall on the commercial dashboard). Defaults to true.
   */
  gate?: boolean;
};

interface ProGateContextValue {
  /** Whether the user has submitted their email */
  hasEmail: boolean;
  /** The captured user data (if any) */
  userData: CapturedUserData | null;
  /** Trigger the email capture modal. Returns whether the modal opened. */
  triggerGate: (trigger: GateTrigger, meta?: GateFireMeta) => boolean;
  /** Check if the gate should be shown (based on page views, etc.) */
  shouldShowGate: () => boolean;
  /** Record a page view and potentially trigger gate */
  recordPageView: (page: string, options?: RecordPageViewOptions) => void;
  /** Track a blocked action (e.g., CSV download attempt) */
  trackBlockedAction: (action: string) => void;
}

const ProGateContext = createContext<ProGateContextValue | null>(null);

interface ProGateProviderProps {
  children: ReactNode;
  /** Number of page views before showing gate (default: 3) */
  pageViewThreshold?: number;
}

// Which triggers block dismissal, and which skip the passive checks, now live
// in gate-logic.ts (isBlockingTrigger / isPassiveTrigger) so they are unit
// tested. BRO-4623 P1-15: csv/json downloads are no longer blocking.

export function ProGateProvider({ children, pageViewThreshold = emailCaptureConfig.pageViewGate.threshold }: ProGateProviderProps) {
  // Email capture is per-market. A visitor subscribed to Broadway must still be
  // offered the West End list when browsing /west-end (and vice versa) — otherwise
  // the dominant market's subscribers permanently suppress the other market's
  // pop-up. The hasEmail gate and EmailCaptureModal share venue-aware routing.
  const pathname = usePathname();
  const marketId = useCurrentMarket();
  const market = marketId === 'west-end' || marketId === 'off-west-end' ? 'west-end' : 'broadway';

  // Signed-in users NEVER see capture pop-ups: sign-in auto-subscribes them to
  // the main list (src/lib/auto-subscribe.ts), and this gate also covers new
  // devices where localStorage has no subscribed flag yet (owner, 2026-07-13).
  // Safe when the userAccounts flag is off — useAuth falls back to
  // isAuthenticated:false defaults outside an AuthProvider.
  const { isAuthenticated, showSignIn, signInModalOpen } = useAuth();
  // Pop-up A/B (BRO-9366): account box vs email form at the passive moments.
  // Unresolved or missing flag = email, so this is off until the flag exists.
  const popupAskFlag = usePostHogFlag(POPUP_ACCOUNT_FLAG, market === 'broadway');

  // Initialize hasEmail synchronously from the CURRENT market's subscription, so an
  // already-subscribed user is never transiently treated as hasEmail=false on the
  // first render — that window could fire a page-view nag before the [market]
  // effect below commits. SSR-safe: isFormspreeSubscribed try/catches localStorage
  // and returns false on the server (the gated modal is ssr:false anyway).
  const [hasEmail, setHasEmail] = useState(() => isFormspreeSubscribed(market));
  const [userData, setUserData] = useState<CapturedUserData | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalTrigger, setModalTrigger] = useState<GateTrigger>('page_view_limit');
  const [modalBlocking, setModalBlocking] = useState(false);
  const [exitIntentFired, setExitIntentFired] = useState(false);
  // Track whether ANY passive modal (exit intent, scroll depth, page view limit) has fired this session
  const [passiveModalFired, setPassiveModalFired] = useState(false);
  // Guards against scheduling more than one delayed page_view_limit attempt —
  // separate from passiveModalFired so a suppressed attempt (see recordPageView)
  // doesn't falsely latch the shared "a passive modal fired" flag.
  const pageViewLimitScheduledRef = useRef<boolean>(false);
  const [isReturnVisitor, setIsReturnVisitor] = useState(false);
  const [isClient, setIsClient] = useState(false);
  // Recapture: true when pre-fix modal user needs to be re-shown the modal to capture via Formspree
  const [needsRecapture, setNeedsRecapture] = useState(false);
  // Per-PAGE dwell clock for the exit-intent gate — resets on every pathname
  // change. A provider-lifetime clock would let a visitor who's dwelled 5s+
  // anywhere in the session arm exit-intent instantly on every new page
  // thereafter — same "reflexive fire" bug this gate exists to prevent, just
  // deferred to the second page instead of the first (2026-07-14 review).
  const exitIntentPageMountRef = useRef<number>(0);
  useEffect(() => {
    exitIntentPageMountRef.current = Date.now();
  }, [pathname]);

  // Session page-view counter — increments on every pathname change (incl.
  // first mount), persisted to sessionStorage so it survives SPA navigation.
  // Read (not depended-on) inside triggerGate, same pattern as the ref above.
  const sessionPageViewsRef = useRef<number>(0);
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(SESSION_PAGEVIEWS_KEY);
      const next = (raw ? parseInt(raw, 10) || 0 : 0) + 1;
      sessionStorage.setItem(SESSION_PAGEVIEWS_KEY, String(next));
      sessionPageViewsRef.current = next;
    } catch {
      // sessionStorage unavailable (private mode, or blocked). Was
      // `+= 1` — harmless for SPA navigation (the ref survives across
      // pathname changes within one JS load), but a full-document reload on
      // every navigation re-runs the whole component from a fresh ref at 0,
      // so this counter would relatch at 1 forever and permanently block
      // every passive gate for that visitor (2026-09-15 review, gate-cold-
      // start teardown: this is now a 100%-of-traffic guard, not one arm of
      // an A/B, so the failure mode affects everyone, not half). Fail OPEN
      // like every other guard in this gate (shouldSuppressPassiveGate does
      // the same on a corrupt localStorage read) — treat storage failure as
      // "can't verify engagement, so don't block on it" rather than
      // "assume zero engagement forever."
      sessionPageViewsRef.current = emailCaptureConfig.minPageViewsForPassiveGate;
    }
  }, [pathname]);

  // Load saved user data on mount
  useEffect(() => {
    setIsClient(true);
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      const formspreeSubscribed = isFormspreeSubscribed();

      // NOTE: hasEmail is derived per-market in the dedicated effect below — do NOT
      // set it globally here, or a subscriber to one market is treated as subscribed
      // everywhere and never sees the other market's pop-up.
      if (saved) {
        const parsed = JSON.parse(saved) as CapturedUserData;
        setUserData(parsed);

        // Recapture: user submitted via the broken pre-fix modal (Jan 29 – Mar 12, 2026).
        // Their email was only saved to localStorage, not sent to Formspree.
        // Re-show the modal non-blockingly once so we can capture it properly.
        if (!formspreeSubscribed && localStorage.getItem(RECAPTURED_KEY) !== 'true') {
          localStorage.setItem(RECAPTURED_KEY, 'true'); // Only attempt once
          setNeedsRecapture(true);
        }
      }

      // Check if return visitor (visited 1+ days ago, no email)
      const lastVisit = localStorage.getItem(LAST_VISIT_KEY);
      const now = Date.now();
      if (lastVisit) {
        const daysSinceVisit = (now - parseInt(lastVisit, 10)) / (1000 * 60 * 60 * 24);
        if (daysSinceVisit > 1 && !saved && !formspreeSubscribed) {
          setIsReturnVisitor(true);
        }
      }
      localStorage.setItem(LAST_VISIT_KEY, String(now));
    } catch {
      // localStorage not available
    }
  }, []);

  // Derive hasEmail from the CURRENT market's subscription state. Re-runs on
  // navigation between markets so a Broadway-only subscriber who lands on a
  // /west-end page is still gated as "no email" and gets the WE pop-up.
  useEffect(() => {
    if (!isClient) return;
    setHasEmail(isFormspreeSubscribed(market));
  }, [market, isClient]);

  // Analytics props stamped when the current modal fired (variant + source) —
  // merged into gate_modal_shown / gate_modal_dismissed / email_captured so the
  // A/B analysis can attribute every event to an arm and demix the
  // return_visitor trigger name (which both the scroll and mouseleave paths reuse).
  const [gateFireMeta, setGateFireMeta] = useState<GateFireMeta & {
    pageViewCount?: number;
    minPageViewsForPassiveGate?: number;
  }>({});

  // Returns whether the modal actually opened. Callers MUST gate their own
  // "already fired this session" latches (exitIntentFired, scrollFired,
  // passiveModalFired) on this return value — setting them unconditionally
  // before calling triggerGate would permanently disarm the trigger for the
  // rest of the tab session on every early return below (cooldown, cold-start
  // page-count gate, excluded path, etc.), even though no modal was ever
  // shown (2026-07-20 review: caught before ship — see call sites).
  const triggerGate = useCallback((trigger: GateTrigger, meta: GateFireMeta = {}): boolean => {
    if (isAuthenticated) return false; // Signed-in users are auto-subscribed — never nag
    if (hasEmail) return false; // Don't show if already have email
    if (modalOpen) return false; // Don't stack modals
    // Nor over a sign-in box someone opened (rating, watchlist, menu): the
    // account arm would replace its context and pending action (BRO-9366).
    if (signInModalOpen) return false;
    // Don't trigger on excluded pages (feedback, submit-review, etc.)
    if (emailCaptureConfig.excludedPaths.some(p => window.location.pathname.startsWith(p))) return false;
    const blocking = isBlockingTrigger(trigger);
    // Passive asks (exit_intent, scroll_depth, return_visitor) wait for the
    // page minimum and stay quiet for passiveGateCooldownDays after a
    // dismissal. Blocking gates and user-initiated gates (csv/json download,
    // the user clicked the action) are exempt; recapture is already one-shot
    // via RECAPTURED_KEY. See isPassiveTrigger in gate-logic.ts.
    if (isPassiveTrigger(trigger)) {
      // Never stack the main-list ask over a show page's Profitability Scorecard
      // sign-up, which is a separate list (BRO-6210).
      if (isMoneyGateInView()) return false;
      // Don't ask before the visitor has shown real engagement this session
      // (2026-07-20 audit; ran as the 'gate-cold-start' A/B 2026-07-21 to
      // 2026-09-15, concluded as the permanent default for all traffic — see
      // docs/experiments/gate-cold-start.md "Conclusion").
      if (!hasSeenEnoughPages(sessionPageViewsRef.current, emailCaptureConfig.minPageViewsForPassiveGate)) {
        return false;
      }
      try {
        if (shouldSuppressPassiveGate(
          localStorage.getItem(GATE_DISMISSED_KEY),
          Date.now(),
          emailCaptureConfig.passiveGateCooldownDays,
        )) return false;
      } catch { /* localStorage unavailable — fail open, show the modal */ }
    }
    const askVariant = passiveAskVariant({
      flagValue: popupAskFlag,
      isWestEnd: market === 'west-end',
      signInAvailable: isSupabaseConfigured(),
      trigger,
    });
    const fireMeta = {
      ...meta,
      pageViewCount: sessionPageViewsRef.current,
      minPageViewsForPassiveGate: emailCaptureConfig.minPageViewsForPassiveGate,
      // Which arm the visitor is in, stamped only on test-eligible asks
      // (Broadway, passive) so downloads, page-view gates and West End never
      // enter either arm. 'unresolved' = flag never loaded (excluded).
      ...(market === 'broadway' && isPassiveTrigger(trigger)
        ? { ask_variant: popupArmLabel(popupAskFlag, askVariant) }
        : {}),
    };
    if (askVariant === 'account') {
      // Same moments, same 14-day pause; the sign-in box replaces the form.
      // gate_modal_shown/dismissed keep firing so both arms share one funnel;
      // a completed sign-in is counted from sign_in_completed (source popup_*).
      captureEvent('gate_modal_shown', { trigger, copyVersion: COPY_VERSION, ...fireMeta });
      gaEvent('gate_modal_shown', { trigger, copyVersion: COPY_VERSION, ...fireMeta });
      showSignIn('popup', `popup_${trigger}`, {
        onDismiss: () => {
          try {
            localStorage.setItem(GATE_DISMISSED_KEY, String(Date.now()));
          } catch { /* localStorage unavailable — cooldown just won't persist */ }
          captureEvent('gate_modal_dismissed', { trigger, copyVersion: COPY_VERSION, ...fireMeta });
          gaEvent('gate_modal_dismissed', { trigger, copyVersion: COPY_VERSION, ...fireMeta });
        },
      });
      return true;
    }
    setGateFireMeta({
      ...fireMeta,
      pageViewCount: sessionPageViewsRef.current,
      minPageViewsForPassiveGate: emailCaptureConfig.minPageViewsForPassiveGate,
    });
    setModalTrigger(trigger);
    setModalBlocking(blocking);
    setModalOpen(true);
    return true;
  }, [isAuthenticated, hasEmail, modalOpen, signInModalOpen, popupAskFlag, market, showSignIn]);

  const handleModalClose = useCallback(() => {
    if (modalBlocking) return; // Can't close blocking modals
    // Close FIRST — nothing below may keep the modal stuck open (Safari
    // Lockdown/private mode can throw on localStorage.setItem).
    setModalOpen(false);
    // Only a passive ask starts the cooldown. Closing the csv/json waitlist
    // modal on /biz must not silence exit-intent / scroll asks elsewhere.
    if (dismissStartsCooldown(modalTrigger)) {
      try {
        localStorage.setItem(GATE_DISMISSED_KEY, String(Date.now()));
      } catch { /* localStorage unavailable — cooldown just won't persist */ }
    }
    captureEvent('gate_modal_dismissed', { trigger: modalTrigger, copyVersion: COPY_VERSION, ...gateFireMeta });
    gaEvent('gate_modal_dismissed', { trigger: modalTrigger, copyVersion: COPY_VERSION, ...gateFireMeta });
  }, [modalBlocking, modalTrigger, gateFireMeta]);

  // Recapture: fire non-blocking modal after 4s for pre-fix users who need re-submission to Formspree
  useEffect(() => {
    if (!needsRecapture || !isClient || isAuthenticated) return;
    const timer = setTimeout(() => {
      setGateFireMeta({
        pageViewCount: sessionPageViewsRef.current,
        minPageViewsForPassiveGate: emailCaptureConfig.minPageViewsForPassiveGate,
      });
      setModalTrigger('recapture');
      setModalBlocking(false);
      setModalOpen(true);
      setNeedsRecapture(false);
    }, 4000);
    return () => clearTimeout(timer);
  }, [needsRecapture, isClient, isAuthenticated]);

  // Listen for mid-session subscriptions from inline forms (FooterEmailCapture, etc.)
  useEffect(() => {
    const handleSubscribed = () => {
      // Re-evaluate for the current market rather than blanket-true, so subscribing
      // to one market doesn't suppress the other market's pop-up.
      setHasEmail(isFormspreeSubscribed(market));
      setModalOpen(false);
    };
    window.addEventListener('bsc_subscribed', handleSubscribed);
    return () => window.removeEventListener('bsc_subscribed', handleSubscribed);
  }, [market]);

  // Exit intent detection - fires when mouse leaves viewport toward top (desktop only)
  useEffect(() => {
    if (!emailCaptureConfig.exitIntent.enabled) return;
    if (!isClient || hasEmail || exitIntentFired || passiveModalFired) return;

    const handleMouseLeave = (e: MouseEvent) => {
      // Only trigger when mouse leaves through the top of the viewport, and only
      // after a minimum dwell time ON THIS PAGE — without this a reflexive mouse
      // move toward the tab/address bar milliseconds after a page loads counted
      // as "exit intent" (2026-07-14 audit: exit_intent was the single largest
      // gate trigger by volume — 2,253 shown/30d — with zero dwell gate, unlike
      // scroll_depth which already required minTimeOnPageSec). Uses its own
      // exitIntentPageMountRef (resets per pathname) — kept separate from the
      // mobile-timing effect's mountTimeRef below even though both are now
      // page-scoped, since exit-intent and the mobile scroll gate are
      // mutually exclusive by device (desktop vs touch) and independently
      // tunable.
      const elapsedSec = (Date.now() - exitIntentPageMountRef.current) / 1000;
      if (e.clientY <= 0 && !modalOpen && elapsedSec >= emailCaptureConfig.exitIntent.minTimeOnPageSec) {
        // Only latch "fired" on an actual open — a suppressed attempt (still
        // cold, in cooldown) must leave the listener armed to retry later.
        const opened = triggerGate(isReturnVisitor ? 'return_visitor' : 'exit_intent', { trigger_source: 'mouseleave' });
        if (opened) {
          setExitIntentFired(true);
          setPassiveModalFired(true);
        }
      }
    };

    document.addEventListener('mouseleave', handleMouseLeave);
    return () => document.removeEventListener('mouseleave', handleMouseLeave);
  }, [isClient, hasEmail, exitIntentFired, passiveModalFired, isReturnVisitor, modalOpen, triggerGate]);

  // ── Mobile gate timing A/B ('mobile-gate-timing' PostHog flag) ─────────────
  // Resolve the flag BEFORE arming the scroll listener — flags load 0.5-5s after
  // mount, and a fast scroller crossing the threshold pre-resolution would get
  // control behavior while PostHog's sticky assignment records the variant
  // (contaminated arms). After 5s unresolved, use control behavior with the
  // fallback label so analysis excludes those users from the control arm.
  // Only expose touch devices while the mobile gate is enabled.
  const mobileGateEnabled = isClient && emailCaptureConfig.mobileScrollGate.enabled
    && window.matchMedia('(pointer: coarse)').matches;
  const mobileGateFlag = usePostHogFlag(MOBILE_GATE_FLAG, mobileGateEnabled);
  const [mobileGateTimedOut, setMobileGateTimedOut] = useState(false);
  useEffect(() => {
    if (!mobileGateEnabled || mobileGateFlag !== undefined) return;
    const timeout = setTimeout(() => setMobileGateTimedOut(true), 5000);
    return () => clearTimeout(timeout);
  }, [mobileGateEnabled, mobileGateFlag]);
  // Per-PAGE dwell clock for the mobile scroll gate — resets on every pathname
  // change, same pattern as exitIntentPageMountRef above. Previously this was
  // a single mountTimeRef set once per ProGateProvider mount (the provider
  // lives in the root layout, so it mounts once per tab session): a visitor
  // who'd already dwelled past minTimeOnPageSec on an earlier page would have
  // the scroll gate armed instantly on every subsequent page navigation,
  // regardless of how long they'd been on the NEW page (2026-07-21 audit,
  // card 39d637c5416f81db8daaf14a98daf533 — filed as a live-experiment
  // deferral, then confirmed via the PostHog API that the 'mobile-gate-timing'
  // flag has never been created, so there is no live split to protect; this
  // is a plain production dwell-gate bug, same class as the exit-intent fix).
  const mountTimeRef = useRef<number>(0);
  useEffect(() => {
    mountTimeRef.current = Date.now();
  }, [pathname]);

  // Mobile scroll-depth detection — replaces exit intent for touch devices
  const [scrollFired, setScrollFired] = useState(false);
  useEffect(() => {
    if (!emailCaptureConfig.mobileScrollGate.enabled) return;
    if (!isClient || hasEmail || scrollFired || passiveModalFired) return;
    if (mobileGateFlag === undefined && !mobileGateTimedOut) return;

    // Only fire on touch devices (no fine pointer = mobile/tablet)
    const isTouchDevice = window.matchMedia('(pointer: coarse)').matches;
    if (!isTouchDevice) return;

    const params = getMobileGateParams(mobileGateFlag ?? null);
    const abVariant = buildGateAbVariant(params.timing);
    let fired = false;

    const handleScroll = () => {
      if (fired || modalOpen) return;

      // Time-on-page from MOUNT (see mountTimeRef). Both arms keep a minimum —
      // the variant's small floor guards against instant fire on back-navigation
      // scroll restoration, it is not a treatment lever.
      const elapsedSec = (Date.now() - mountTimeRef.current) / 1000;
      if (elapsedSec < params.minTimeOnPageSec) return;

      // Check scroll depth
      const scrollTop = window.scrollY || document.documentElement.scrollTop;
      const docHeight = document.documentElement.scrollHeight - window.innerHeight;
      if (docHeight <= 0) return;
      const scrollPct = scrollTop / docHeight;

      if (scrollPct >= params.scrollThreshold) {
        // Only latch "fired" on an actual open — a suppressed attempt (still
        // cold, in cooldown) must leave the listener armed to retry later.
        const opened = triggerGate(isReturnVisitor ? 'return_visitor' : 'scroll_depth', {
          trigger_source: 'scroll',
          ab_variant: abVariant,
        });
        if (opened) {
          fired = true;
          setScrollFired(true);
          setPassiveModalFired(true);
        }
      }
    };

    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, [isClient, hasEmail, scrollFired, passiveModalFired, isReturnVisitor, modalOpen, triggerGate, mobileGateFlag, mobileGateTimedOut]);

  const handleModalSubmit = useCallback((data: CapturedUserData) => {
    // Save to localStorage
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch {
      // localStorage not available
    }

    setUserData(data);
    setHasEmail(true);
    setModalOpen(false);

    // Email is already captured via Formspree in the inline forms (header, footer, etc.)
    // This modal path only saves locally to gate content access
  }, []);

  const shouldShowGate = useCallback(() => {
    if (hasEmail) return false;
    if (!isClient) return false;

    try {
      const views = JSON.parse(localStorage.getItem(PAGE_VIEW_KEY) || '{}');
      const totalViews = Object.values(views).reduce((sum: number, v) => sum + (v as number), 0);
      return totalViews >= pageViewThreshold;
    } catch {
      return false;
    }
  }, [hasEmail, isClient, pageViewThreshold]);

  const recordPageView = useCallback((page: string, options: RecordPageViewOptions = {}) => {
    if (!isClient) return;
    // BRO-4623 P1-15: callers can opt out of the page_view_limit wall (/biz).
    const gateEnabled = options.gate !== false;

    try {
      const views = JSON.parse(localStorage.getItem(PAGE_VIEW_KEY) || '{}');
      views[page] = (views[page] || 0) + 1;
      localStorage.setItem(PAGE_VIEW_KEY, JSON.stringify(views));

      // Track in analytics
      captureEventWhenReady('biz_page_view', { page });

      // Check if should show gate (skip if already shown a passive modal this
      // session, or already scheduled a page_view_limit attempt — a ref, not
      // passiveModalFired, so a suppressed attempt doesn't wrongly disarm the
      // OTHER passive triggers' shared "already fired" latch).
      const totalViews = Object.values(views).reduce((sum: number, v) => sum + (v as number), 0);
      if (gateEnabled && totalViews >= pageViewThreshold && !hasEmail && !passiveModalFired && !pageViewLimitScheduledRef.current) {
        pageViewLimitScheduledRef.current = true;
        // Show gate after short delay to let page render
        setTimeout(() => {
          if (triggerGate('page_view_limit', { trigger_source: 'page_views' })) {
            setPassiveModalFired(true);
          }
        }, 2000);
      }
    } catch {
      // localStorage not available
    }
  }, [isClient, pageViewThreshold, hasEmail, passiveModalFired, triggerGate]);

  const trackBlockedAction = useCallback((action: string) => {
    captureEventWhenReady('csv_click_blocked', { action, had_email: hasEmail });
  }, [hasEmail]);

  return (
    <ProGateContext.Provider
      value={{
        hasEmail,
        userData,
        triggerGate,
        shouldShowGate,
        recordPageView,
        trackBlockedAction,
      }}
    >
      {children}
      {/* Mounted on every page: a failed chunk must not take the page down (BRO-7494). */}
      <LazyChunkBoundary>
      <EmailCaptureModal
        isOpen={modalOpen}
        onClose={handleModalClose}
        onSubmit={handleModalSubmit}
        trigger={modalTrigger}
        blocking={modalBlocking}
        analyticsProps={gateFireMeta}
      />
      </LazyChunkBoundary>
    </ProGateContext.Provider>
  );
}

export function useProGate() {
  const context = useContext(ProGateContext);
  if (!context) {
    throw new Error('useProGate must be used within a ProGateProvider');
  }
  return context;
}
