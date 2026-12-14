'use client';

/**
 * "Did you mean x@gmail.com?" for every email sign-up form (BRO-9313).
 * Offered once on submit, never forced: "Keep mine" (or pressing submit
 * again) sends the address as typed. Same look as the Profitability gate's
 * original hint. Rules live in src/lib/email-typo.js.
 */
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { suggestEmailFix } from '@/lib/email-typo';

interface Options {
  email: string;
  setEmail: (email: string) => void;
  /** Re-focus the input after a choice. Default: the nearest email input around the hint. */
  focusInput?: () => void;
}

export function useEmailTypoHint({ email, setEmail, focusInput }: Options): {
  /** Call first in onSubmit. True means stop: the hint is now showing. */
  pauseForHint: () => boolean;
  /** Call from the input's onChange so a stale hint disappears. */
  clearHint: () => void;
  hint: ReactNode;
} {
  const [suggestion, setSuggestion] = useState<string | null>(null);
  const [keepMine, setKeepMine] = useState('');

  const pauseForHint = useCallback(() => {
    const typed = email.trim();
    if (!typed || typed === keepMine) return false;
    const fix = suggestEmailFix(typed);
    if (!fix) return false;
    setKeepMine(typed); // offered once: submitting again goes ahead
    setSuggestion(fix);
    return true;
  }, [email, keepMine]);

  const clearHint = useCallback(() => setSuggestion(null), []);

  const hint = suggestion ? (
    <EmailTypoHint
      suggestion={suggestion}
      onUse={() => { setEmail(suggestion); setSuggestion(null); focusInput?.(); }}
      onKeep={() => { setSuggestion(null); focusInput?.(); }}
    />
  ) : null;

  return { pauseForHint, clearHint, hint };
}

/** The email input nearest the hint, so focus can return there once the hint's buttons unmount. */
function nearestEmailInput(from: HTMLElement | null): HTMLInputElement | null {
  for (let el = from?.parentElement ?? null; el; el = el.parentElement) {
    const input = el.querySelector<HTMLInputElement>('input[type="email"]');
    if (input) return input;
  }
  return null;
}

export function EmailTypoHint({ suggestion, onUse, onKeep }: { suggestion: string; onUse: () => void; onKeep: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  // A keyboard user's focus sits on the button that is about to unmount; send it back to the input.
  const thenFocus = (fn: () => void) => () => {
    const input = nearestEmailInput(ref.current);
    fn();
    if (input && document.activeElement !== input) requestAnimationFrame(() => input.focus());
  };
  return (
    // role="alert": announced when it appears, which a pre-filled role="status" often is not.
    <div ref={ref} role="alert" className="email-typo-hint mt-3 flex flex-wrap items-center justify-center gap-x-3 gap-y-2 rounded-lg border border-score-tepid/30 bg-score-tepid/10 px-3 py-2 text-left text-xs text-gray-200">
      <span className="min-w-0 break-all">Did you mean <strong className="text-white">{suggestion}</strong>?</span>
      <span className="flex gap-2">
        <button
          type="button"
          onClick={thenFocus(onUse)}
          className="min-h-[36px] rounded-full border border-brand bg-brand/10 px-3 font-medium text-brand focus:outline-none focus-visible:ring-2 focus-visible:ring-brand"
        >
          Use it
        </button>
        <button
          type="button"
          onClick={thenFocus(onKeep)}
          className="min-h-[36px] rounded-full border border-white/10 bg-white/5 px-3 font-medium text-gray-300 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-brand"
        >
          Keep mine
        </button>
      </span>
    </div>
  );
}
