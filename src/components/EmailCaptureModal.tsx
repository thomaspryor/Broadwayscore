'use client';

/**
 * EmailCaptureModal - Modal for capturing user emails before premium actions
 * Phase 0: Monetization optionality
 */

import { useState, useEffect, useCallback } from 'react';
import { usePathname } from 'next/navigation';
import { buildSignupBody } from '@/lib/signup-city';
import { captureEvent } from '@/lib/posthog-events';
import { gaEvent } from '@/lib/analytics/ga-event';
import { Modal, ModalCloseButton } from '@/components/show-cards';
import { SUBSCRIBED_KEY_PREFIX } from '@/hooks/useFormspreeSubscribed';
import { useCurrentMarket } from '@/hooks/useCurrentMarket';
import { getTriggerCopy, getSubmitLabel, COPY_VERSION, type GateTrigger } from '@/lib/gate-logic';
import { useEmailTypoHint } from '@/components/EmailTypoHint';

const FORMSPREE_SUBSCRIBER_FORM_ID = process.env.NEXT_PUBLIC_FORMSPREE_SUBSCRIBER_FORM_ID || '';
const FORMSPREE_WESTEND_SUBSCRIBER_FORM_ID = process.env.NEXT_PUBLIC_FORMSPREE_WESTEND_SUBSCRIBER_FORM_ID || '';

// Re-exported for existing importers (ProGateContext.tsx et al.) — the type
// itself now lives in gate-logic.ts alongside getTriggerCopy (task #586).
export type { GateTrigger };

interface EmailCaptureModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (data: CapturedUserData) => void;
  trigger: GateTrigger;
  /** If true, modal cannot be dismissed — user must enter email */
  blocking?: boolean;
  /**
   * Extra analytics props stamped by ProGateContext at fire time (A/B variant,
   * trigger_source and session page views), merged into shown/captured events.
   */
  analyticsProps?: Record<string, string | number | undefined>;
}

export interface CapturedUserData {
  email: string;
  name?: string;
  company?: string;
  role?: string;
  capturedAt: string;
  trigger: GateTrigger;
}

const ROLE_OPTIONS = [
  { value: '', label: 'Select your role (optional)' },
  { value: 'investor', label: 'Investor / Producer' },
  { value: 'industry', label: 'Industry Professional' },
  { value: 'press', label: 'Press / Journalist' },
  { value: 'academic', label: 'Academic / Researcher' },
  { value: 'fan', label: 'Theater Fan' },
  { value: 'other', label: 'Other' },
];

export default function EmailCaptureModal({
  isOpen,
  onClose,
  onSubmit,
  trigger,
  blocking = false,
  analyticsProps = {},
}: EmailCaptureModalProps) {
  const [email, setEmail] = useState('');
  const { pauseForHint, clearHint, hint } = useEmailTypoHint({ email, setEmail });
  const [name, setName] = useState('');
  const [company, setCompany] = useState('');
  const [role, setRole] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const pathname = usePathname();

  const marketId = useCurrentMarket();
  const isWE = marketId === 'west-end' || marketId === 'off-west-end';
  const formId = isWE ? FORMSPREE_WESTEND_SUBSCRIBER_FORM_ID : FORMSPREE_SUBSCRIBER_FORM_ID;
  const marketKey = isWE ? 'west-end' : 'broadway';
  const copy = getTriggerCopy(trigger, isWE);

  // Only show extra fields (name, company, role) for biz-specific triggers
  const showExtraFields = trigger === 'csv_download' || trigger === 'json_download' || trigger === 'page_view_limit';

  // The extra fields made this variant taller than the panel's 85vh cap on a
  // 390x844 phone, so "Maybe later" sat below the fold behind an inner scroll
  // (BRO-4623). Below sm it drops the decorative icon and tightens spacing so
  // both buttons fit; inputs stay above a 44px tap target. sm and up, and the
  // shorter single-field variants, keep the original layout.
  const compact = showExtraFields;
  const fieldPad = compact ? 'py-2.5 sm:py-3' : 'py-3';

  // Don't autoFocus for passive triggers — keyboard pop mid-scroll is jarring on mobile
  const shouldAutoFocus = trigger !== 'scroll_depth' && trigger !== 'exit_intent' && trigger !== 'return_visitor';

  // Track modal shown
  useEffect(() => {
    if (isOpen) {
      captureEvent('gate_modal_shown', { trigger, is_return_visitor: trigger === 'return_visitor', copyVersion: COPY_VERSION, ...analyticsProps });
      gaEvent('gate_modal_shown', { trigger, is_return_visitor: trigger === 'return_visitor', copyVersion: COPY_VERSION, ...analyticsProps });
    }
    // analyticsProps is set by ProGateContext before isOpen flips; identity may
    // change per fire but only isOpen/trigger should re-emit the event.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, trigger]);

  const handleSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    // Basic email validation
    if (!email || !email.includes('@') || !email.includes('.')) {
      setError('Please enter a valid email address');
      return;
    }
    if (pauseForHint()) return;

    setIsSubmitting(true);

    try {
      const userData: CapturedUserData = {
        email: email.toLowerCase().trim(),
        name: name.trim() || undefined,
        company: company.trim() || undefined,
        role: role || undefined,
        capturedAt: new Date().toISOString(),
        trigger,
      };

      // Submit to Formspree so the email is actually captured server-side.
      // Missing formId (env var absent from a build) must FAIL VISIBLY — the old
      // `if (formId)` skip showed "Subscribed!" while capturing nothing.
      if (!formId) {
        setError('Something went wrong. Please try again.');
        setIsSubmitting(false);
        return;
      }
      {
        const body = buildSignupBody({
          email: userData.email,
          source: `modal-${trigger}`,
          market: marketKey,
          page: pathname || '/',
          pathname,
          firstName: userData.name || undefined,
          isSubscriber: true,
        });
        const res = await fetch(`https://formspree.io/f/${formId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          setError('Something went wrong. Please try again.');
          setIsSubmitting(false);
          return;
        }
        // Mark as subscribed so inline forms (header/footer) don't nag again
        try {
          localStorage.setItem(SUBSCRIBED_KEY_PREFIX + marketKey, 'true');
          window.dispatchEvent(new Event('bsc_subscribed'));
        } catch { /* noop */ }
      }

      // Track email capture
      const captureProps = {
        has_name: !!userData.name,
        has_company: !!userData.company,
        role: userData.role || 'none',
        trigger,
        is_return_visitor: trigger === 'return_visitor',
        copyVersion: COPY_VERSION,
        ...analyticsProps,
      };
      captureEvent('email_captured', captureProps);
      gaEvent('email_captured', captureProps);

      onSubmit(userData);

      // Reset form
      setEmail('');
      setName('');
      setCompany('');
      setRole('');
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  }, [email, name, company, role, trigger, formId, marketKey, pathname, onSubmit, pauseForHint]);

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="md"
      closeOnBackdrop={!blocking}
      closeOnEscape={!blocking}
      ariaLabel="Email capture"
    >
      {!blocking && (
        <ModalCloseButton onClick={onClose} className="absolute top-4 right-4 z-10" />
      )}

        {/* Header */}
        <div className={`px-6 text-center ${compact ? 'pt-6 pb-3 sm:pt-8 sm:pb-4' : 'pt-8 pb-4'}`}>
          <div className={`w-16 h-16 mx-auto mb-4 rounded-full bg-brand/20 items-center justify-center ${compact ? 'hidden sm:flex' : 'flex'}`}>
            <svg className="w-8 h-8 text-brand" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
            </svg>
          </div>
          {/* Without the icon the heading starts level with the close X, so it is inset to clear it. */}
          <h2 id="modal-title" className={`font-bold text-white mb-2 ${compact ? 'text-xl px-6 sm:text-2xl sm:px-0' : 'text-2xl'}`}>
            {copy.heading}
          </h2>
          <p className="text-gray-400">
            {copy.subheading}
          </p>
          {copy.example && (
            <p className="mt-3 inline-block px-3 py-1.5 bg-surface border border-white/10 rounded-lg text-sm text-gray-300">
              {copy.example}
            </p>
          )}
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="px-6 pb-6">
          <div className={compact ? 'space-y-3 sm:space-y-4' : 'space-y-4'}>
            {/* Email - Required */}
            <div>
              <label htmlFor="email" className="block text-sm font-medium text-gray-300 mb-1">
                Email <span className="text-red-400">*</span>
              </label>
              <input
                type="email"
                id="email"
                value={email}
                onChange={(e) => { setEmail(e.target.value); clearHint(); }}
                placeholder="you@gmail.com"
                required
                className={`w-full px-4 ${fieldPad} bg-surface border border-white/10 rounded-lg text-white placeholder-fg-placeholder focus:outline-none focus:ring-2 focus:ring-brand focus:border-transparent transition-all`}
                autoFocus={shouldAutoFocus}
              />
              {hint}
            </div>

            {/* Name, Company, Role - Only for biz-specific triggers */}
            {showExtraFields && (
              <>
                <div>
                  <label htmlFor="name" className="block text-sm font-medium text-gray-300 mb-1">
                    Name <span className="text-fg-muted">(optional)</span>
                  </label>
                  <input
                    type="text"
                    id="name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Jane Smith"
                    className={`w-full px-4 ${fieldPad} bg-surface border border-white/10 rounded-lg text-white placeholder-fg-placeholder focus:outline-none focus:ring-2 focus:ring-brand focus:border-transparent transition-all`}
                  />
                </div>

                <div>
                  <label htmlFor="company" className="block text-sm font-medium text-gray-300 mb-1">
                    Company <span className="text-fg-muted">(optional)</span>
                  </label>
                  <input
                    type="text"
                    id="company"
                    value={company}
                    onChange={(e) => setCompany(e.target.value)}
                    placeholder="Broadway Productions LLC"
                    className={`w-full px-4 ${fieldPad} bg-surface border border-white/10 rounded-lg text-white placeholder-fg-placeholder focus:outline-none focus:ring-2 focus:ring-brand focus:border-transparent transition-all`}
                  />
                </div>

                <div>
                  <label htmlFor="role" className="block text-sm font-medium text-gray-300 mb-1">
                    Role <span className="text-fg-muted">(optional)</span>
                  </label>
                  <select
                    id="role"
                    value={role}
                    onChange={(e) => setRole(e.target.value)}
                    className={`w-full px-4 ${fieldPad} bg-surface border border-white/10 rounded-lg text-white focus:outline-none focus:ring-2 focus:ring-brand focus:border-transparent transition-all appearance-none cursor-pointer`}
                    style={{ backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' fill='none' viewBox='0 0 24 24' stroke='%239ca3af'%3E%3Cpath stroke-linecap='round' stroke-linejoin='round' stroke-width='2' d='M19 9l-7 7-7-7'/%3E%3C/svg%3E")`, backgroundRepeat: 'no-repeat', backgroundPosition: 'right 12px center', backgroundSize: '20px' }}
                  >
                    {ROLE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value} className="bg-surface-raised">
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            )}
          </div>

          {/* Error message */}
          {error && (
            <p className="mt-3 text-sm text-red-400">{error}</p>
          )}

          {/* Submit button */}
          <button
            type="submit"
            disabled={isSubmitting}
            className="w-full mt-6 px-6 py-4 bg-cta hover:bg-cta-hover disabled:bg-cta/50 text-white text-shadow-cta text-base font-bold rounded-lg shadow-lg shadow-brand/20 transition-colors focus:outline-none focus:ring-2 focus:ring-brand focus:ring-offset-2 focus:ring-offset-surface-raised"
          >
            {isSubmitting ? (
              <span className="flex items-center justify-center gap-2">
                <svg className="animate-spin w-5 h-5" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                </svg>
                Submitting...
              </span>
            ) : (
              getSubmitLabel(trigger)
            )}
          </button>

          {/* Privacy note */}
          <p className="mt-4 text-xs text-fg-muted text-center">
            {showExtraFields
              ? 'We respect your privacy. No spam, unsubscribe anytime.'
              : 'Join thousands of theater fans \u00B7 No spam, unsubscribe anytime.'}
          </p>
          {!blocking && (
            // Deliberately subordinate to the submit button (task #586, 2026-08-10
            // audit: 68% dismiss vs 0.6% conversion) — no underline until hover,
            // smaller and dimmer than the body copy above it, no default button chrome.
            <button
              type="button"
              onClick={onClose}
              className="block mx-auto mt-3 text-xs text-fg-muted hover:text-gray-300 hover:underline underline-offset-4 transition-colors"
            >
              Maybe later
            </button>
          )}
        </form>
    </Modal>
  );
}
