'use client';

/**
 * Continue with Google / Continue with Apple, in the providers' own button
 * styles (BRO-8203: the owner asked why ours did not look like the standard
 * ones). Shared by the sign-in box and the signed-out My Shows page so the two
 * can never drift apart again.
 *
 * Google: the light theme from Google's branding guidelines (white fill,
 * #747775 outline, #1F1F1F label, the full-colour G).
 * https://developers.google.com/identity/branding-guidelines
 * Apple: the white style Apple's guidelines give for dark backgrounds (white
 * fill, black logo and label).
 * https://developer.apple.com/design/human-interface-guidelines/sign-in-with-apple
 */

import type { MouseEvent } from 'react';

export type AuthProvider = 'google' | 'apple';

interface ProviderButtonsProps {
  onSignIn: (provider: AuthProvider, event: MouseEvent<HTMLButtonElement>) => void;
  /** Both buttons off (a sign-in is already under way). */
  disabled?: boolean;
  /** Apple only: its popup is not set up (Safari blocks a late popup). */
  appleNotReady?: boolean;
  /** Apple only: setting it up failed, so it is off but no longer "busy". */
  appleFailed?: boolean;
  /** Label shown on both while a sign-in is under way. */
  busyLabel?: string | null;
}

// Shared shape. The colours below are the providers' own, so they are the one
// place this file uses fixed values instead of the site's tokens.
const BASE = 'w-full min-h-[44px] flex items-center justify-center gap-3 px-4 py-2.5 rounded-lg border text-sm font-medium transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface-elevated';

export function GoogleLogo({ className = 'w-5 h-5' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
      <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 01-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" />
      <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
      <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" />
      <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
    </svg>
  );
}

export function AppleLogo({ className = 'w-5 h-5' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M17.05 20.28c-.98.95-2.05.88-3.08.4-1.09-.5-2.08-.48-3.24 0-1.44.62-2.2.44-3.06-.4C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.65.72 3.4 1.8-3.12 1.87-2.38 5.98.48 7.13-.57 1.5-1.31 2.99-2.54 4.09zM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25z" />
    </svg>
  );
}

export default function ProviderButtons({ onSignIn, disabled = false, appleNotReady = false, appleFailed = false, busyLabel = null }: ProviderButtonsProps) {
  return (
    <div className="space-y-3">
      <button
        type="button"
        onClick={e => onSignIn('google', e)}
        disabled={disabled}
        data-provider="google"
        className={`${BASE} bg-white text-[#1F1F1F] border-[#747775] hover:bg-[#F2F2F2]`}
      >
        <GoogleLogo />
        {busyLabel ?? 'Continue with Google'}
      </button>
      <button
        type="button"
        onClick={e => onSignIn('apple', e)}
        disabled={disabled || appleNotReady}
        aria-busy={(appleNotReady && !appleFailed) || undefined}
        data-provider="apple"
        className={`${BASE} bg-white text-black border-white hover:bg-[#F2F2F2]`}
      >
        <AppleLogo />
        {busyLabel ?? 'Continue with Apple'}
      </button>
    </div>
  );
}
