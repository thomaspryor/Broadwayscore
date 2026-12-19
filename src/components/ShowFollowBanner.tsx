'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { useFormspreeCapture } from '@/hooks/useFormspreeCapture';
import { isFormspreeSubscribed } from '@/hooks/useFormspreeSubscribed';
import { emailCaptureConfig } from '@/config/email-capture';
import { isMoneyGateInView } from '@/lib/money-gate';
import { SHOW_EMAIL_COPY } from '@/config/email-list-copy';
import { useEmailTypoHint } from '@/components/EmailTypoHint';
import { useAuth } from '@/contexts/AuthContext';

const DISMISSED_PREFIX = 'bsc_show_follow_dismissed_';
const FOLLOW_PREFIX = 'bsc_show_follow_subscribed_';

interface ShowFollowBannerProps {
  showId: string;
  showTitle: string;
  /** Metro slug for a local show (e.g. 'chicago-il'); tags the signup by city. */
  city?: string | null;
  /** The show has had its opening night (open or closed): the promise is news, not the first score. */
  hasOpened?: boolean;
}

export default function ShowFollowBanner({ showId, showTitle, city, hasOpened = false }: ShowFollowBannerProps) {
  const bannerEnabled = emailCaptureConfig.showFollowBanner.enabled;
  // Signed-in members already have an account email: never ask them for one (BRO-7696).
  // The per-show email follow list stays for signed-out visitors (BRO-4897).
  const { isAuthenticated, loading: authLoading } = useAuth();

  const [visible, setVisible] = useState(false);
  const [moneyGateInView, setMoneyGateInView] = useState(false);
  const [dismissed, setDismissed] = useState(true);
  const [alreadyFollowing, setAlreadyFollowing] = useState(false);
  const [email, setEmail] = useState('');
  const { pauseForHint, clearHint, hint } = useEmailTypoHint({ email, setEmail });

  const loopsOptions = useMemo(() => ({
    userGroup: 'show-follower',
    source: 'show-page',
    showId,
    showTitle,
    city,
  }), [showId, showTitle, city]);

  const { status, errorMessage, submit, isSubscribed } = useFormspreeCapture(loopsOptions);

  // Check dismiss state, subscription, and per-show follow state
  useEffect(() => {
    if (!bannerEnabled) return;
    try {
      const isFollowingShow = localStorage.getItem(`${FOLLOW_PREFIX}${showId}`) === 'true';
      if (isFollowingShow) {
        setAlreadyFollowing(true);
        return;
      }
      const wasDismissed = localStorage.getItem(`${DISMISSED_PREFIX}${showId}`);
      if (!wasDismissed && !isFormspreeSubscribed()) {
        setDismissed(false);
      }
    } catch { /* noop */ }
  }, [showId, bannerEnabled]);

  // Scroll-triggered visibility
  useEffect(() => {
    if (dismissed || isSubscribed || alreadyFollowing) return;

    const handleScroll = () => {
      const scrollHeight = document.documentElement.scrollHeight - window.innerHeight;
      if (scrollHeight > 0) {
        const pct = window.scrollY / scrollHeight;
        // Held, and hidden if already up, while the Profitability Scorecard's own
        // sign-up is on screen (BRO-6210).
        const gateInView = isMoneyGateInView();
        setMoneyGateInView(gateInView);
        if (pct >= emailCaptureConfig.showFollowBanner.scrollThreshold && !gateInView) {
          setVisible(true);
        }
      }
    };

    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, [dismissed, isSubscribed, alreadyFollowing]);

  const handleDismiss = useCallback(() => {
    setVisible(false);
    setDismissed(true);
    try {
      localStorage.setItem(`${DISMISSED_PREFIX}${showId}`, 'true');
    } catch { /* noop */ }
  }, [showId]);

  const handleSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    if (pauseForHint()) return;
    const ok = await submit(email);
    if (ok) {
      // Save per-show follow state
      try {
        localStorage.setItem(`${FOLLOW_PREFIX}${showId}`, 'true');
      } catch { /* noop */ }

      setEmail('');
      setAlreadyFollowing(true);
      setTimeout(() => {
        setVisible(false);
        setDismissed(true);
      }, 3000);
    }
  }, [email, submit, showId, showTitle, pauseForHint]);

  // Show "Following" pill if already following this show
  if (alreadyFollowing) return null;

  if (isAuthenticated || authLoading || dismissed || isSubscribed || !visible || moneyGateInView) return null;

  // Success state
  if (status === 'success' || status === 'already_subscribed') {
    return (
      <div className="fixed bottom-0 left-0 right-0 z-50 bg-surface-raised border-t border-white/10 shadow-2xl animate-in slide-in-from-bottom">
        <div className="max-w-3xl mx-auto px-4 py-3 flex items-center justify-center gap-2 text-sm text-emerald-400">
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
          </svg>
          <span>{SHOW_EMAIL_COPY.success(showTitle)}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed bottom-0 left-0 right-0 z-50 bg-surface-raised border-t border-white/10 shadow-2xl animate-in slide-in-from-bottom">
      <div className="max-w-3xl mx-auto px-4 py-3">
        <div className="flex items-start gap-3">
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-white leading-tight mb-2">
              {SHOW_EMAIL_COPY.prompt(showTitle, hasOpened)}
            </p>
            <form onSubmit={handleSubmit} className="flex gap-2">
              <label htmlFor="show-follow-email" className="sr-only">Email address</label>
              <input
                id="show-follow-email"
                type="email"
                value={email}
                onChange={(e) => { setEmail(e.target.value); clearHint(); }}
                placeholder="email@example.com"
                required
                className="flex-1 min-w-0 px-3 py-2 bg-surface border border-white/10 rounded-lg text-sm text-white placeholder-fg-placeholder focus:outline-none focus:ring-2 focus:ring-brand focus:border-transparent"
              />
              <button
                type="submit"
                disabled={status === 'submitting'}
                className="px-4 py-2 bg-cta hover:bg-cta-hover disabled:bg-cta/50 text-white text-shadow-cta text-sm font-semibold rounded-lg transition-colors whitespace-nowrap"
              >
                {status === 'submitting' ? '...' : SHOW_EMAIL_COPY.button}
              </button>
            </form>
            {hint}
            {status === 'error' && errorMessage && (
              <p className="mt-1 text-xs text-red-400">{errorMessage}</p>
            )}
          </div>
          <button
            onClick={handleDismiss}
            className="flex-shrink-0 p-1 text-fg-muted hover:text-white transition-colors mt-0.5"
            aria-label="Dismiss"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
