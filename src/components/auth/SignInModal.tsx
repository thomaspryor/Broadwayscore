'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Modal, ModalCloseButton } from '@/components/show-cards';
import { prepareAppleSignIn } from '@/lib/apple-auth';
import ProviderButtons from './ProviderButtons';
import EmailCodeForm, { type EmailAuthResult } from './EmailCodeForm';

type SignInContext = 'rating' | 'watchlist' | 'watchlist_local' | 'generic' | 'critic' | 'prediction' | 'popup';

interface SignInModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSignIn: (provider: 'google' | 'apple') => void;
  /** Email sign-in with a one-time code (BRO-6575). Hidden when omitted. */
  onSendEmailCode?: (email: string) => Promise<EmailAuthResult>;
  onVerifyEmailCode?: (email: string, code: string) => Promise<EmailAuthResult>;
  context?: SignInContext;
  loading?: boolean;
  error?: string | null;
}

const CONTEXT_HEADLINES: Record<SignInContext, string> = {
  rating: 'Sign in to save your rating',
  watchlist: 'Sign in to save your To See list',
  watchlist_local: 'Saved. Keep your list with a free account',
  // "Sign in" alone read as "for people who already have an account", and
  // email-list members assumed they did (BRO-4893).
  // Design B "Benefits first" (owner pick, BRO-8203): the payoff before the
  // buttons. The line under it still names both paths (BRO-4893).
  generic: 'Your shows, saved.',
  // Critics claiming their page (owner 2026-11-04): speak to them, not to theatergoers.
  critic: 'Sign in to claim your page',
  prediction: 'Save your prediction',
  // Unprompted pop-up (BRO-9366 A/B): lead with the opening-night payoff the
  // email pop-up sells, since the visitor has not asked for anything yet.
  popup: 'Never miss an opening night',
};

/**
 * What a free account gets you, listed above the buttons (BRO-8203: desktop
 * visitors started sign-in at 24% against 39% on phones). Not for critics,
 * who are claiming a page rather than keeping lists.
 */
export const SIGN_IN_BENEFITS = [
  'Keep track of the shows you’ve seen',
  'Save shows to your To See list',
  'Find your lists on every device',
] as const;

const SHOW_BENEFITS: Record<SignInContext, boolean> = {
  rating: true,
  watchlist: true,
  watchlist_local: true,
  generic: true,
  critic: false,
  prediction: true,
  popup: true,
};

const CONTEXT_SUBTEXT: Record<SignInContext, string> = {
  rating: 'Your rating will be saved automatically after sign-in.',
  watchlist: 'Your To See list will be saved automatically after sign-in.',
  watchlist_local: "Your list is on this device for now. Sign in to see it on your phone and computer, and we'll move it over for you.",
  generic: 'Create a free account or sign in to:',
  critic: 'A free account lets you add a photo, bio and links to your critic page.',
  prediction: "Create a free account or sign in. We'll save your prediction, then show you our forecast if we have one.",
  popup: 'Get every new CriticScore by email. A free account also lets you:',
};

export default function SignInModal({ isOpen, onClose, onSignIn, onSendEmailCode, onVerifyEmailCode, context = 'generic', loading = false, error = null }: SignInModalProps) {
  const [appleReady, setAppleReady] = useState(false);
  const [emailMode, setEmailMode] = useState(false);
  // Every opening starts at the provider buttons.
  useEffect(() => {
    if (!isOpen) setEmailMode(false);
  }, [isOpen]);
  const [prepareError, setPrepareError] = useState<string | null>(null);
  // Set Apple up while the box is open, so the tap opens its popup directly
  // (Safari blocks a popup that opens after any waiting).
  useEffect(() => {
    let cancelled = false;
    setAppleReady(false);
    setPrepareError(null);
    if (isOpen && !loading) {
      prepareAppleSignIn().then(() => {
        if (!cancelled) setAppleReady(true);
      }).catch(() => {
        if (!cancelled) setPrepareError('Apple sign-in is unavailable. Please try again, or continue with Google.');
      });
    }
    return () => { cancelled = true; };
  }, [isOpen, loading]);

  return (
    <Modal isOpen={isOpen} onClose={onClose} zIndex={80} maxWidth="sm" ariaLabel="Sign in or create a free account">
      <div className="p-6">
        <ModalCloseButton onClick={onClose} className="absolute top-4 right-4" />

        {/* Logo */}
        <div className="flex items-center justify-center mb-4">
          <span className="text-lg font-bold text-white">Broadway<span className="text-gradient">Scorecard</span></span>
        </div>

        {/* Headline */}
        <h2 className="text-lg font-bold text-white text-center mb-1">
          {CONTEXT_HEADLINES[context]}
        </h2>
        <p className={`text-sm text-gray-400 text-center ${SHOW_BENEFITS[context] && !emailMode ? 'mb-4' : 'mb-6'}`}>
          {emailMode && (context === 'generic' || context === 'popup') ? 'Create a free account or sign in with your email.' : CONTEXT_SUBTEXT[context]}
        </p>

        {SHOW_BENEFITS[context] && !emailMode && (
          <ul className="mx-auto mb-6 w-fit space-y-2" data-testid="sign-in-benefits">
            {SIGN_IN_BENEFITS.map(line => (
              <li key={line} className="flex items-start gap-2.5 text-sm text-gray-200">
                <svg className="w-4 h-4 mt-0.5 flex-shrink-0 text-status-open" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                </svg>
                <span>{line}</span>
              </li>
            ))}
          </ul>
        )}

        {emailMode && onSendEmailCode && onVerifyEmailCode ? (
          <EmailCodeForm
            onSendCode={onSendEmailCode}
            onVerifyCode={onVerifyEmailCode}
            onBack={() => setEmailMode(false)}
            disabled={loading}
          />
        ) : (
        /* Sign in buttons: Google and Apple first, email third (owner, 2026-10-30) */
        <div className="space-y-3">
          <ProviderButtons
            onSignIn={provider => onSignIn(provider)}
            disabled={loading}
            appleNotReady={!appleReady}
            appleFailed={!!prepareError}
            busyLabel={loading ? 'Signing in...' : null}
          />

          {onSendEmailCode && onVerifyEmailCode && (
            <>
              <div className="flex items-center gap-3 pt-1" aria-hidden="true">
                <div className="h-px flex-1 bg-white/10" />
                <span className="text-xs text-fg-muted">or</span>
                <div className="h-px flex-1 bg-white/10" />
              </div>
              <button
                type="button"
                onClick={() => setEmailMode(true)}
                disabled={loading}
                className="w-full min-h-[44px] flex items-center justify-center gap-3 px-4 py-2.5 bg-transparent text-gray-200 font-medium text-sm rounded-lg border border-white/20 hover:bg-surface-overlay disabled:opacity-50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface-elevated"
              >
                <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden="true">
                  <rect x="3" y="5" width="18" height="14" rx="2" />
                  <path d="M3 7l9 6 9-6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                Continue with email
              </button>
            </>
          )}
        </div>
        )}

        {(error || prepareError) && (
          <p role="alert" className="mt-4 text-sm text-score-skip">
            {error || prepareError}
          </p>
        )}

        {/* Footer */}
        <p className="mt-5 text-center text-xs text-gray-400 leading-relaxed">
          New here? This creates your free account. You&apos;ll also get our Broadway opening night emails; unsubscribe anytime. By continuing, you agree to our{' '}
          <Link href="/terms" target="_blank" className="underline hover:text-gray-200">Terms</Link> and{' '}
          <Link href="/privacy" target="_blank" className="underline hover:text-gray-200">Privacy Policy</Link>.
        </p>
      </div>
    </Modal>
  );
}
