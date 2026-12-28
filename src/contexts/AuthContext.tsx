'use client';

import { createContext, useContext, useState, useCallback, useEffect, useRef, type ReactNode } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseClient, hasStoredSupabaseSession, isSupabaseConfigured, markOAuthRedirect, onSupabaseClientReady, SUPABASE_STORAGE_KEY, urlHasAuthResult } from '@/lib/supabase';
import { isAuthCallbackPath } from '@/lib/analytics/redact-url';
import { saveReturnUrl, clearReturnUrl, clearPendingAction, safeReturnPath, takeSignInParam } from '@/lib/deferred-auth';
import { recordSignInIntent, clearMidFlowSignIn } from '@/lib/signin-intent';
import { oauthRedirectUrl } from '@/lib/auth-redirect';
import { autoSubscribeOnSignIn } from '@/lib/auto-subscribe';
import { recordMoneySignIn } from '@/lib/money-gate';
import type { UserProfile } from '@/types/user';
import SignInModal from '@/components/auth/SignInModal';
import { signInWithAppleSDK } from '@/lib/apple-auth';
import {
  trackUgc,
  reportUgcError,
  setAnalyticsUser,
  markSignInStarted,
  markSignInFailed,
  markSignInCompleted,
} from '@/lib/ugc-analytics';

type ModalContext = 'rating' | 'watchlist' | 'watchlist_local' | 'generic' | 'critic' | 'prediction' | 'popup';

export type DeleteAccountResult = 'deleted' | 'session_expired' | 'failed';

interface AuthContextValue {
  user: { id: string; email: string } | null;
  profile: UserProfile | null;
  loading: boolean;
  isAuthenticated: boolean;
  /**
   * `source` names the entry point for analytics (e.g. 'my_shows').
   * `returnTo` is the page to land on afterwards; the current page when
   * omitted.
   */
  signIn: (provider: 'google' | 'apple', source?: string, returnTo?: string) => void;
  signOut: () => Promise<void>;
  /** Email a one-time sign-in code. `source`/`returnTo` as for signIn. */
  sendEmailCode: (email: string, source: string, returnTo?: string) => Promise<{ error?: string }>;
  /** Sign in with the code from that email. */
  verifyEmailCode: (email: string, code: string, source: string, returnTo?: string) => Promise<{ error?: string }>;
  /**
   * Sign in with the Google credential from the One Tap card (BRO-6917 Part 5).
   * Stays on the page: no redirect. On a failure the normal sign-in box opens
   * with a plain message, so the visitor is never left with nothing.
   */
  signInWithGoogleCredential: (credential: string) => Promise<{ error?: string }>;
  /** True while the normal sign-in box is open (One Tap stays away then). */
  signInModalOpen: boolean;
  /**
   * Permanently delete the signed-in account and everything it saved (the
   * delete-account edge function), then sign out. Resolves 'deleted' on
   * success. On failure the user stays signed in and the error is reported;
   * 'session_expired' means the server refused the sign-in token.
   */
  deleteAccount: () => Promise<DeleteAccountResult>;
  /**
   * Show sign-in modal. `context` picks the headline; `source` names the
   * button that asked (e.g. 'show_bookmark') so the funnel shows which entry
   * points bring sign-ups. `returnTo` is where sign-in lands afterwards (the
   * menu and header send people to My Shows); the current page when omitted.
   * Pass it here rather than calling saveReturnUrl() yourself: signIn() saves
   * the return page itself and would overwrite yours (BRO-4894).
   */
  showSignIn: (context?: ModalContext, source?: string, options?: SignInOptions) => void;
}

export interface SignInOptions {
  /** Same-site path to land on after sign-in, e.g. '/my-shows'. */
  returnTo?: string;
  /** Called when the visitor closes the box without signing in (BRO-9366 pop-up cooldown). */
  onDismiss?: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * AuthProvider — wraps the app to provide auth state.
 *
 * CRITICAL: Renders children normally when Supabase client is null
 * (feature flag OFF or during SSG build). This is NOT optional —
 * breaking this will crash the static export.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<{ id: string; email: string } | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalContext, setModalContext] = useState<ModalContext>('generic');
  const [modalSource, setModalSource] = useState<string>('generic');
  const [modalReturnTo, setModalReturnTo] = useState<string | null>(null);
  // The opener's close callback (BRO-9366): the pop-up stamps its cooldown.
  const modalOnDismissRef = useRef<(() => void) | null>(null);
  const [signInLoading, setSignInLoading] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);

  // Google sign-in leaves for Google with the box showing "Signing in..." and
  // both buttons disabled. Safari (iOS above all) restores the page from its
  // back-forward cache when the person comes back with Back, state included,
  // so without this the box stayed stuck and nothing but a reload could clear
  // it (BRO-4894: an iPhone did exactly that on 2026-10-08 and gave up).
  useEffect(() => {
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) setSignInLoading(false);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  // Initialize auth state on mount.
  // The Supabase SDK is loaded only when it can matter: a saved sign-in on
  // this device, an OAuth return page or OAuth result in the URL, or (later)
  // a sign-in, import or any other caller of getSupabaseClient(). Anonymous
  // visitors never download it, and their auth state settles at once
  // (signed out).
  useEffect(() => {
    if (!isSupabaseConfigured()) {
      setLoading(false);
      return;
    }

    let unsubscribe: (() => void) | undefined;
    let cancelled = false;

    const attach = (client: SupabaseClient) => {
      if (cancelled || unsubscribe) return;
      // Get existing session
      client.auth.getSession().then(({ data: { session } }) => {
        setAnalyticsUser(session?.user?.id ?? null);
        if (session?.user) {
          setUser({ id: session.user.id, email: session.user.email || '' });
          loadProfile(session.user.id);
          // Restored sessions too (not just fresh SIGNED_IN): users who signed
          // up before auto-subscribe shipped must still land on the list.
          // Fire-and-forget; internally idempotent.
          if (session.user.email) autoSubscribeOnSignIn(session.user.email);
        }
        setLoading(false);
      });

      // Listen for auth state changes
      const { data: { subscription } } = client.auth.onAuthStateChange((event, session) => {
        if (event === 'SIGNED_IN' && session?.user) {
          setUser({ id: session.user.id, email: session.user.email || '' });
          setAnalyticsUser(session.user.id);
          // No-op unless a sign-in was started on this device (SIGNED_IN also
          // fires for restored sessions and tab refocus).
          markSignInCompleted(session.user);
          // IMPORTANT: Do NOT await Supabase queries here.
          // _notifyAllSubscribers awaits this callback during initialize(),
          // but getSession() awaits initializePromise — creating a deadlock.
          // Fire-and-forget is safe; loadProfile has its own error handling.
          loadProfile(session.user.id);
          // Signing in = joining the main mailing list (owner decision 2026-07-13).
          // Also fire-and-forget — never await inside this callback (deadlock note above).
          if (session.user.email) autoSubscribeOnSignIn(session.user.email);
          // Signed in, not dismissed: the opener's close callback must not
          // fire on a later, unrelated box (BRO-9366).
          modalOnDismissRef.current = null;
          setModalOpen(false);
          setSignInLoading(false);

          // Pending action execution handled by consuming components
          // (e.g. ShowHeroRedesign reads and clears the pending action)
        } else if (event === 'SIGNED_OUT') {
          setAnalyticsUser(null);
          setUser(null);
          setProfile(null);
        }
      });

      unsubscribe = () => subscription.unsubscribe();
    };

    // Whoever loads the client first, attach to it then.
    const stopWaiting = onSupabaseClientReady(attach);

    if (hasStoredSupabaseSession() || isAuthCallbackPath(window.location.pathname) || urlHasAuthResult()) {
      getSupabaseClient().then((client) => {
        if (!client && !cancelled) setLoading(false);
      });
    } else {
      setAnalyticsUser(null);
      setLoading(false);
    }

    // Signed in from another tab: load the SDK so this tab follows.
    const onStorage = (e: StorageEvent) => {
      if (e.key === SUPABASE_STORAGE_KEY && e.newValue) void getSupabaseClient();
    };
    window.addEventListener('storage', onStorage);

    return () => {
      cancelled = true;
      stopWaiting();
      window.removeEventListener('storage', onStorage);
      unsubscribe?.();
    };
  }, []);

  const loadProfile = async (userId: string) => {
    const client = await getSupabaseClient();
    if (!client) return;

    try {
      const { data } = await client
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .single();

      if (data) {
        const profile = data as UserProfile;
        // If display_name or avatar_url is missing, backfill from auth metadata
        if (!profile.display_name || !profile.avatar_url) {
          await ensureProfile(userId);
        } else {
          setProfile(profile);
        }
      } else {
        // Profile doesn't exist yet — create it client-side
        await ensureProfile(userId);
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[Auth] loadProfile error:', e);
      await ensureProfile(userId);
    }
  };

  const ensureProfile = async (userId: string) => {
    const client = await getSupabaseClient();
    if (!client) return;

    try {
      const { data: { user: authUser } } = await client.auth.getUser();
      const meta = authUser?.user_metadata || {};
      const { data, error: upsertErr } = await client
        .from('profiles')
        .upsert({
          id: userId,
          display_name: meta.full_name || meta.name || '',
          avatar_url: meta.avatar_url || meta.picture || null,
        }, { onConflict: 'id' })
        .select()
        .single();

      if (upsertErr) {
        // The failed response is already counted by instrumentedFetch; this
        // names it so a missing-profile bug is findable by op.
        // eslint-disable-next-line no-console
        console.error('[Auth] Profile upsert failed:', upsertErr.message);
      }
      if (data) {
        setProfile(data as UserProfile);
      }
    } catch (e) {
      reportUgcError('auth.ensure_profile', { message: e instanceof Error ? e.message : String(e), code: 'exception' });
      // eslint-disable-next-line no-console
      console.error('[Auth] ensureProfile error:', e);
    }
  };

  const signIn = useCallback(async (provider: 'google' | 'apple', source: string = 'unknown', returnTo?: string) => {
    if (!isSupabaseConfigured()) return;
    setSignInError(null);
    // Start the SDK load now but don't await it yet: Apple's popup must open
    // with no await before it (Safari blocks it otherwise, see apple-auth.ts).
    const clientReady = getSupabaseClient();
    markSignInStarted(provider, source);
    recordMoneySignIn(source);

    if (provider === 'apple') {
      // Apple: use JS SDK + signInWithIdToken (bypasses GoTrue code exchange)
      try {
        setSignInLoading(true);
        const result = await signInWithAppleSDK();
        const client = await clientReady;
        if (!client) throw new Error('Supabase client not available');

        const { data, error } = await client.auth.signInWithIdToken({
          provider: 'apple',
          token: result.idToken,
          nonce: result.nonce,
        });

        if (error) throw error;

        // Apple only returns user name on first sign-in — save it
        if (result.user && data.user) {
          const fullName = [result.user.firstName, result.user.lastName].filter(Boolean).join(' ');
          if (fullName) {
            await client.auth.updateUser({
              data: { full_name: fullName },
            });
          }
        }

        // Apple popup flow doesn't navigate the page, so no redirect needed.
        // The onAuthStateChange SIGNED_IN event handles UI updates.
        // Clear any stale return URL from a previous Google flow attempt.
        clearReturnUrl();
        // The menu and header promise My Shows after sign-in; keep that
        // promise on the popup path too (no reload when already there).
        if (returnTo) {
          const target = safeReturnPath(returnTo);
          if (target !== window.location.pathname + window.location.search) window.location.assign(target);
        }
      } catch (err) {
        setSignInLoading(false);
        // User closed popup or Apple error — not a crash. The SDK rejects
        // with { error: 'popup_closed_by_user' } on a plain cancel.
        const raw = (err as { error?: string })?.error
          || (err instanceof Error ? err.message : String(err));
        const cancelled = /popup_closed|cancel/i.test(raw);
        if (!cancelled) {
          setSignInError(raw === 'popup_blocked_by_browser'
            ? 'Your browser blocked the Apple window. Allow pop-ups for this site, or continue with Google.'
            : raw === 'apple_not_prepared'
              ? 'Apple sign-in is getting ready. Please try again, or continue with Google.'
              : 'Apple sign-in could not finish. Please try again, or continue with Google.');
          // Direct entry points (My Shows) need the same visible recovery.
          setModalSource(source);
          setModalReturnTo(returnTo ?? null);
          modalOnDismissRef.current = null;
          setModalOpen(true);
        }
        markSignInFailed('apple', source, cancelled ? 'cancelled' : raw);
        if (!cancelled) reportUgcError('auth.apple_sign_in', { message: raw, code: 'apple' });
        // eslint-disable-next-line no-console
        console.error('[Auth] Apple sign-in error:', err);
      }
      return;
    }

    // Google: standard OAuth redirect flow. The requested page wins; the
    // current page otherwise.
    saveReturnUrl(returnTo);
    const client = await clientReady;
    if (!client) {
      setSignInLoading(false);
      markSignInFailed('google', source, 'client_unavailable');
      return;
    }
    markOAuthRedirect();
    const { error } = await client.auth.signInWithOAuth({
      provider,
      options: {
        redirectTo: oauthRedirectUrl(window.location.origin),
      },
    });
    if (error) {
      // Never navigated away: without this the modal spinner runs forever.
      setSignInLoading(false);
      markSignInFailed('google', source, error.message);
      reportUgcError('auth.google_sign_in', { message: error.message, code: 'oauth_start' });
    }
  }, []);

  // ─── Email sign-in with a one-time code (BRO-6575) ───────────────────
  // signInWithOtp emails a 6-digit code (supabase/templates/
  // sign-in-code.html) and creates the account on first use. Code only, no
  // link: sign-in stays in this tab, whichever device reads the email.
  const sendEmailCode = useCallback(async (email: string, source: string, returnTo?: string): Promise<{ error?: string }> => {
    const client = await getSupabaseClient();
    if (!client) return { error: 'Sign-in is unavailable right now. Please try again.' };
    markSignInStarted('email', source);
    recordMoneySignIn(source);
    const { error } = await client.auth.signInWithOtp({ email, options: { shouldCreateUser: true } });
    if (error) {
      // A too-soon resend (429) is not a failed sign-in: keep the pending
      // marker so the code already sent still counts when typed.
      if (error.status !== 429) markSignInFailed('email', source, error.message);
      if (error.status !== 429) reportUgcError('auth.email_send_code', { message: error.message, code: error.code || 'otp_send', status: error.status });
      return { error: emailAuthErrorMessage(error) };
    }
    trackUgc('sign_in_email_code_sent', { context: source });
    return {};
  }, []);

  const verifyEmailCode = useCallback(async (email: string, code: string, source: string, returnTo?: string): Promise<{ error?: string }> => {
    const client = await getSupabaseClient();
    if (!client) return { error: 'Sign-in is unavailable right now. Please try again.' };
    const { error } = await client.auth.verifyOtp({ email, token: code, type: 'email' });
    if (error) {
      // Not markSignInFailed: it clears the pending sign-in, so a correct
      // code typed next would never count as sign_in_completed.
      trackUgc('sign_in_email_code_rejected', { context: source, reason: (error.code || error.message).slice(0, 80) });
      return { error: emailAuthErrorMessage(error, "That code didn't work. Check it, or send a new one.") };
    }
    // Signed in without leaving the page (SIGNED_IN closes the modal).
    clearReturnUrl();
    if (returnTo) {
      const target = safeReturnPath(returnTo);
      if (target !== window.location.pathname + window.location.search) window.location.assign(target);
    }
    return {};
  }, []);

  // ─── Google One Tap (BRO-6917 Part 5) ────────────────────────────────
  // The card hands back a Google ID token; Supabase verifies it (nonce check is
  // off for Google). Not a redirect, so the page, scroll and anything half-done
  // stay exactly as they were. Counted like every other sign-in: started on the
  // tap, completed by the SIGNED_IN event (context 'one_tap').
  const signInWithGoogleCredential = useCallback(async (credential: string): Promise<{ error?: string }> => {
    const client = await getSupabaseClient();
    if (!client) return { error: 'Sign-in is unavailable right now. Please try again.' };
    // A leftover rating or bookmark marker must not stop the welcome setup.
    recordSignInIntent('one_tap');
    markSignInStarted('google', 'one_tap');
    const { error } = await client.auth.signInWithIdToken({ provider: 'google', token: credential });
    if (error) {
      markSignInFailed('google', 'one_tap', error.message);
      reportUgcError('auth.google_one_tap', { message: error.message, code: error.code || 'id_token', status: error.status });
      // Same recovery as a failed Apple popup: the full box, with a reason.
      setSignInError('Google sign-in could not finish. Please try again, or use another option.');
      setModalContext('generic');
      setModalSource('one_tap');
      setModalReturnTo(null);
      modalOnDismissRef.current = null;
      setModalOpen(true);
      return { error: error.message };
    }
    clearReturnUrl();
    return {};
  }, []);

  const signOut = useCallback(async () => {
    const client = await getSupabaseClient();
    if (!client) return;

    trackUgc('sign_out');
    // This device only. The default ('global') revokes every session the
    // account has, so signing out of the iOS app or another browser silently
    // signed the owner's phone out too (BRO-4822).
    await client.auth.signOut({ scope: 'local' });
    // A draft rating left by a signed-out visitor must not open for whoever signs in next on this device.
    clearPendingAction();
    setAnalyticsUser(null);
    setUser(null);
    setProfile(null);
  }, []);

  const deleteAccount = useCallback(async (): Promise<DeleteAccountResult> => {
    const client = await getSupabaseClient();
    if (!client) return 'failed';

    trackUgc('account_delete_started');
    // The function answers 200 with {ok:false} for handled failures, so
    // check the body, not only the transport error.
    const { data, error } = await client.functions.invoke('delete-account', { body: {} });
    const body = (data ?? null) as { ok?: boolean; error?: string } | null;
    if (error || body?.ok !== true) {
      // 401 from the functions gateway (bad or expired JWT) or the function's
      // own 'unauthorized': the user has to sign in again before retrying.
      const status = (error as { context?: { status?: number } } | null)?.context?.status;
      const expired = status === 401 || body?.error === 'unauthorized';
      reportUgcError('auth.delete_account', {
        message: error?.message || body?.error || 'no ok in response',
        code: expired ? 'session_expired' : body?.error || 'delete_failed',
        status,
      });
      return expired ? 'session_expired' : 'failed';
    }

    trackUgc('account_deleted');
    // Deleting the auth user already revoked its sessions server-side, so
    // only this device's session needs clearing. auth-js still calls /logout
    // and gets a 403 for the deleted user; reportUgcError ignores that.
    await client.auth.signOut({ scope: 'local' }).catch(() => {});
    setAnalyticsUser(null);
    setUser(null);
    setProfile(null);
    return 'deleted';
  }, []);

  const showSignIn = useCallback((context: ModalContext = 'generic', source?: string, options?: SignInOptions) => {
    const src = source || context;
    setSignInError(null);
    setModalContext(context);
    setModalSource(src);
    setModalReturnTo(options?.returnTo ?? null);
    modalOnDismissRef.current = options?.onDismiss ?? null;
    setModalOpen(true);
    // Began mid-task (rating or bookmark)? Then the welcome setup stays away
    // after sign-up (BRO-6917 Part 3). Any other prompt clears an older mark.
    recordSignInIntent(context);
    // Warm the SDK while they choose a provider.
    void getSupabaseClient();
    trackUgc('sign_in_prompt_shown', { context, source: src });
  }, []);

  // `?signin=1` (the account line in our emails, BRO-4893) opens the sign-in
  // modal once auth has settled. Read window.location after mount, not
  // the Next search-params hook (it bails the static export to client rendering,
  // BRO-4597). Strip the param first: Google sign-in returns to the saved URL,
  // and a param left in place would reopen the modal after signing in.
  useEffect(() => {
    if (loading || !isSupabaseConfigured()) return;
    const signInLinkSource = takeSignInParam();
    if (signInLinkSource && !user) showSignIn('generic', signInLinkSource);
  }, [loading, user, showSignIn]);

  const handleModalSignIn = useCallback((provider: 'google' | 'apple') => {
    if (provider !== 'apple') setSignInLoading(true);
    signIn(provider, modalSource, modalReturnTo ?? undefined);
  }, [signIn, modalSource, modalReturnTo]);

  const handleModalSendEmailCode = useCallback(
    (email: string) => sendEmailCode(email, modalSource, modalReturnTo ?? undefined),
    [sendEmailCode, modalSource, modalReturnTo],
  );
  const handleModalVerifyEmailCode = useCallback(
    (email: string, code: string) => verifyEmailCode(email, code, modalSource, modalReturnTo ?? undefined),
    [verifyEmailCode, modalSource, modalReturnTo],
  );

  // What other components get as signIn / sendEmailCode (e.g. the My Shows
  // provider buttons). They start a sign-in with no prompt in front of it, so
  // they must not inherit a leftover mid-task mark. The modal handlers above
  // use the raw functions and keep the mark showSignIn recorded.
  const signInDirect = useCallback<typeof signIn>((...args) => {
    clearMidFlowSignIn();
    return signIn(...args);
  }, [signIn]);
  const sendEmailCodeDirect = useCallback<typeof sendEmailCode>((...args) => {
    clearMidFlowSignIn();
    return sendEmailCode(...args);
  }, [sendEmailCode]);

  const handleModalClose = useCallback(() => {
    setModalOpen(false);
    setModalReturnTo(null);
    clearMidFlowSignIn();
    trackUgc('sign_in_prompt_dismissed', { context: modalContext, source: modalSource });
    const onDismiss = modalOnDismissRef.current;
    modalOnDismissRef.current = null;
    try { onDismiss?.(); } catch { /* the opener's bookkeeping must never keep the box open */ }
  }, [modalContext, modalSource]);

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        loading,
        isAuthenticated: !!user,
        signIn: signInDirect,
        signOut,
        sendEmailCode: sendEmailCodeDirect,
        verifyEmailCode,
        signInWithGoogleCredential,
        signInModalOpen: modalOpen,
        deleteAccount,
        showSignIn,
      }}
    >
      {children}
      <SignInModal
        isOpen={modalOpen}
        onClose={handleModalClose}
        onSignIn={handleModalSignIn}
        onSendEmailCode={handleModalSendEmailCode}
        onVerifyEmailCode={handleModalVerifyEmailCode}
        context={modalContext}
        loading={signInLoading}
        error={signInError}
      />
    </AuthContext.Provider>
  );
}

const DEFAULT_AUTH: AuthContextValue = {
  user: null,
  profile: null,
  loading: false,
  isAuthenticated: false,
  signIn: () => {},
  signOut: async () => {},
  sendEmailCode: async () => ({ error: 'Sign-in is unavailable right now.' }),
  verifyEmailCode: async () => ({ error: 'Sign-in is unavailable right now.' }),
  signInWithGoogleCredential: async () => ({ error: 'Sign-in is unavailable right now.' }),
  signInModalOpen: false,
  deleteAccount: async () => 'failed',
  showSignIn: () => {},
};

/** Plain words for the GoTrue errors email sign-in can hit. */
export function emailAuthErrorMessage(
  error: { message?: string; status?: number; code?: string },
  fallback = 'Something went wrong sending your code. Please try again.',
): string {
  const msg = error.message || '';
  const code = error.code || '';
  // GoTrue error codes first; message text only for older servers.
  if (code === 'over_email_send_rate_limit' || /only request this after/i.test(msg)) {
    return 'Please wait a minute before asking for another code.';
  }
  if (code === 'over_request_rate_limit' || error.status === 429) return 'Too many tries. Please wait a few minutes and try again.';
  if (code === 'email_address_invalid' || /validate email|email address .* invalid/i.test(msg)) return 'Enter a valid email address.';
  if (code === 'otp_expired' || /token has expired or is invalid/i.test(msg)) {
    return "That code didn't work. Check it, or send a new one.";
  }
  return fallback;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  // During SSG prerender, context may be null — return safe defaults
  return context || DEFAULT_AUTH;
}
