'use client';

/**
 * Email settings (BRO-9315). Opened from every email footer (signed link) or
 * from the account menu (signed in). Each tap saves straight to Resend.
 */
import { safeReplaceState } from '@/lib/safe-replace-state';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useAuth } from '@/contexts/AuthContext';
import { getSupabaseClient } from '@/lib/supabase';

type Topic = { key: string; on: boolean };
type List = { key: string; member: boolean; joinable: boolean; topics: Topic[] };
type State = { exists: boolean; unsubscribed: boolean; pausedUntil: string | null; lists: List[] };
type Action = { type: string; topic?: string; on?: boolean; list?: string };

const LIST_LABEL: Record<string, string> = {
  broadway: 'Broadway',
  'west-end': 'West End',
  money: 'Profitability Scorecard',
  fantasy: 'Broadway Fantasy League',
  shows: 'Your shows',
  account: 'Your account',
};

const TOPIC_COPY: Record<string, { name: string; freq: string; about: string }> = {
  bw_weekly: { name: 'Sunday roundup', freq: 'Weekly', about: "The week's new scores, what's opening and closing, and the best deals." },
  bw_opening: { name: 'Opening night scores', freq: 'A few a month', about: "The critics' score the night a new show opens." },
  we_weekly: { name: 'Sunday roundup', freq: 'Weekly', about: "London's week in theatre: new scores, openings and closings." },
  we_opening: { name: 'Opening night scores', freq: 'A few a month', about: "The critics' score the night a new West End show opens." },
  money: { name: 'Monthly money email', freq: 'Monthly', about: 'Which shows are making money, from box office and cost estimates.' },
  fantasy: { name: 'League standings', freq: 'Weekly in season', about: 'Your fantasy league standings while a season runs.' },
  show_updates: { name: 'Show updates', freq: 'Weekly at most', about: 'News about the shows you follow or want to see, only when there is some.' },
  getting_started: { name: 'Getting started', freq: 'First 2 weeks', about: 'A few emails after you make an account to help you get going. They stop on their own.' },
};

// One line under each list a reader can add from this page.
const LIST_BLURB: Record<string, string> = {
  'west-end': "London's Sunday roundup and opening night scores.",
  money: TOPIC_COPY.money.about,
};

const LINK_KEY = 'bsc-email-settings-link';

function formatDay(iso: string) {
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function Toggle({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={onChange}
      className="group flex-none -my-2 -mr-1 p-2 pr-1 min-h-[44px] flex items-center rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand disabled:opacity-50"
    >
      <span className={`relative block w-12 h-7 rounded-full transition-colors ${on ? 'bg-cta' : 'bg-surface-elevated'}`}>
        <span className={`absolute top-[3px] w-[22px] h-[22px] rounded-full transition-all ${on ? 'left-[23px] bg-white' : 'left-[3px] bg-fg-placeholder'}`} />
      </span>
    </button>
  );
}

export default function EmailSettingsClient() {
  const params = useSearchParams();
  // Take the link's address and settings token out of the address bar: the token
  // never expires, and a URL left there ends up in analytics, screenshots and
  // shared links (BRO-9347). They are kept for this tab in sessionStorage, so a
  // reload still works, and a second link opened in the same tab replaces them.
  const qe = params.get('e') || '';
  const qt = params.get('t') || '';
  const [{ e, t }, setLink] = useState<{ e: string; t: string }>(() => {
    if (qe || qt) return { e: qe, t: qt };
    try {
      const saved = JSON.parse(sessionStorage.getItem(LINK_KEY) || 'null');
      if (saved && typeof saved.e === 'string' && typeof saved.t === 'string') return { e: saved.e, t: saved.t };
    } catch { /* storage blocked */ }
    return { e: '', t: '' };
  });
  useEffect(() => {
    if (!qe && !qt) return;
    setLink(prev => (prev.e === qe && prev.t === qt ? prev : { e: qe, t: qt }));
    try { sessionStorage.setItem(LINK_KEY, JSON.stringify({ e: qe, t: qt })); } catch { /* storage blocked */ }
    const url = new URL(window.location.href);
    url.searchParams.delete('e');
    url.searchParams.delete('t');
    safeReplaceState(`${url.pathname}${url.search}${url.hash}`, window.history.state, { immediate: true });
  }, [qe, qt]);
  const hasLink = Boolean(e && t && t !== 'none');
  const { user, loading: authLoading } = useAuth();

  const [state, setState] = useState<State | null>(null);
  const [email, setEmail] = useState('');
  const [phase, setPhase] = useState<'loading' | 'ready' | 'need-link' | 'not-found' | 'error' | 'left'>('loading');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState('');
  const [linkEmail, setLinkEmail] = useState(e && e.includes('@') && !e.includes('{') ? e : '');
  const [linkSent, setLinkSent] = useState(false);
  // After a screen change, focus the new heading so keyboard and screen-reader users are not left on a button that is gone.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const moveFocus = useRef(false);
  useEffect(() => {
    if (moveFocus.current) { moveFocus.current = false; headingRef.current?.focus(); }
  }, [phase]);

  const authHeader = useCallback(async (): Promise<Record<string, string>> => {
    if (hasLink) return {};
    const client = await getSupabaseClient();
    const token = client ? (await client.auth.getSession()).data.session?.access_token : null;
    return token ? { Authorization: `Bearer ${token}` } : {};
  }, [hasLink]);

  const load = useCallback(async () => {
    const headers = await authHeader();
    if (!hasLink && !headers.Authorization) { setPhase('need-link'); return; }
    const qs = hasLink ? `?e=${encodeURIComponent(e)}&t=${encodeURIComponent(t)}` : '';
    try {
      const res = await fetch(`/api/email-prefs${qs}`, { headers, cache: 'no-store' });
      const body = await res.json();
      if (!body.ok) { setPhase(res.status === 401 ? 'need-link' : 'error'); return; }
      setEmail(body.email);
      setState(body.state);
      setPhase(body.state.exists || body.state.lists.some((l: List) => l.member) ? 'ready' : 'not-found');
    } catch {
      setPhase('error');
    }
  }, [authHeader, e, t, hasLink]);

  useEffect(() => {
    if (!hasLink && authLoading) return;
    void load();
  }, [load, hasLink, authLoading, user]);

  const act = async (action: Action, message: string) => {
    setBusy(true);
    setSaved('');
    try {
      const res = await fetch('/api/email-prefs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(await authHeader()) },
        body: JSON.stringify(hasLink ? { e, t, action } : { action }),
      });
      const body = await res.json();
      if (!body.ok) { setSaved('Something went wrong. Please try again.'); return; }
      setState(body.state);
      setSaved(message);
      // The page changes screens here: start the new one at the top, or the
      // "keep the Sunday roundup" offer sits off-screen above the reader.
      const next = action.type === 'unsubscribe_all' ? 'left' : 'ready';
      if (next !== phase) { window.scrollTo({ top: 0 }); moveFocus.current = true; }
      setPhase(next);
    } catch {
      setSaved('Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const requestLink = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/email-prefs/link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: linkEmail }) });
      if (res.ok) setLinkSent(true);
      else setSaved("We couldn't send a link just now. Please try again in a minute.");
    } catch {
      setSaved("We couldn't send a link just now. Please try again in a minute.");
    } finally {
      setBusy(false);
    }
  };

  if (phase === 'loading') return <div role="status" className="text-center text-fg-muted">Loading your settings...</div>;

  if (phase === 'need-link' || phase === 'error') {
    return (
      <div>
        <h1 className="text-2xl font-bold text-white mb-2">Your email settings</h1>
        <p className="text-fg-muted mb-6">
          {phase === 'error'
            ? "We couldn't load your settings just now."
            : hasLink || e ? "That link isn't working." : 'Get a link to your settings by email.'}
          {' '}Enter your email and we&apos;ll send you a fresh link.
        </p>
        {linkSent ? (
          <div className="card p-4 text-white">
            If that address is on our list, a link is on its way. It can take a minute or two.
          </div>
        ) : (
          <form className="flex flex-col sm:flex-row gap-3" onSubmit={(ev) => { ev.preventDefault(); void requestLink(); }}>
            <label htmlFor="prefs-link-email" className="sr-only">Your email address</label>
            <input
              id="prefs-link-email"
              type="email"
              required
              value={linkEmail}
              onChange={(ev) => setLinkEmail(ev.target.value)}
              placeholder="you@example.com"
              className="ph-mask flex-1 px-4 py-3 rounded-lg bg-surface-elevated text-white placeholder:text-fg-placeholder border border-white/10"
            />
            <button type="submit" disabled={busy} className="px-5 py-3 rounded-lg bg-cta hover:bg-cta-hover text-white font-semibold disabled:opacity-60">
              Email me a link
            </button>
          </form>
        )}
        {!linkSent && saved && <p className="text-sm text-score-skip mt-3" role="alert">{saved}</p>}
        <p className="text-sm text-fg-muted mt-6">
          {/* A full page load: AuthContext reads ?signin=1 on load and opens the sign-in box (BRO-4893). */}
          Have an account? <a href="/email-settings?signin=1" className="text-brand hover:text-brand-hover">Sign in</a> and come back here.
        </p>
      </div>
    );
  }

  if (phase === 'not-found') {
    return (
      <div>
        <h1 className="text-2xl font-bold text-white mb-2">Your email settings</h1>
        <p className="ph-mask text-fg-muted">{email} isn&apos;t on any of our email lists, so you aren&apos;t getting any emails from us.</p>
        <Link href="/" className="inline-block mt-6 text-brand hover:text-brand-hover">Back to Broadway Scorecard</Link>
      </div>
    );
  }

  if (!state) return null;

  if (phase === 'left') {
    const hasWeekly = state.lists.some((l) => l.member && l.topics.some((x) => x.key.endsWith('_weekly')));
    return (
      <div className="text-center pt-6">
        <div className="w-14 h-14 mx-auto mb-5 rounded-full bg-status-open/10 border border-status-open/25 flex items-center justify-center text-status-open text-2xl" aria-hidden="true">✓</div>
        <h1 ref={headingRef} tabIndex={-1} className="text-2xl font-bold text-white mb-2 outline-none">You&apos;re unsubscribed</h1>
        <p className="ph-mask text-fg-muted">You won&apos;t get any more emails from us at {email}.</p>
        {hasWeekly && (
          <div className="card p-5 mt-8 text-left">
            <p className="font-semibold text-white mb-1">Was it too many emails?</p>
            <p className="text-fg-muted text-sm mb-4">You can keep just the Sunday roundup instead: one short email a week.</p>
            <button
              type="button"
              disabled={busy}
              onClick={() => act({ type: 'keep_roundup' }, "Done. You'll get just the Sunday roundup.")}
              className="w-full py-3 rounded-lg bg-cta hover:bg-cta-hover text-white font-bold disabled:opacity-60"
            >
              Keep the Sunday roundup
            </button>
            {saved && <p className="text-sm text-score-skip mt-3" role="alert">{saved}</p>}
          </div>
        )}
        <button type="button" onClick={() => { setSaved(''); moveFocus.current = true; setPhase('ready'); window.scrollTo({ top: 0 }); }} className="mt-4 min-h-[44px] px-3 text-sm text-fg-muted hover:text-white">
          See all my email settings
        </button>
      </div>
    );
  }

  const members = state.lists.filter((l) => l.member);
  const others = state.lists.filter((l) => !l.member && l.joinable);
  const hasWeekly = members.some((l) => l.topics.some((x) => x.key.endsWith('_weekly')));

  return (
    <div>
      <h1 ref={headingRef} tabIndex={-1} className="text-2xl font-bold text-white mb-1 outline-none">Your email settings</h1>
      <p className="text-fg-muted mb-5"><span className="ph-mask">For {email}.</span> Changes save as you tap.</p>

      {state.unsubscribed && (
        <div className="card p-4 mb-5 text-sm text-white">You&apos;re unsubscribed from everything. Turn on anything below to start getting it again.</div>
      )}
      {state.pausedUntil && !state.unsubscribed && (
        <div className="card p-4 mb-5 flex items-center justify-between gap-3">
          <p className="text-sm text-white">Your emails are paused until {formatDay(state.pausedUntil)}.</p>
          <button type="button" disabled={busy} onClick={() => act({ type: 'resume' }, 'Your emails are back on.')} className="flex-none min-h-[44px] px-2 text-sm font-semibold text-brand hover:text-brand-hover">
            Resume now
          </button>
        </div>
      )}

      {!state.unsubscribed && !state.pausedUntil && (
        <div className="grid grid-cols-2 gap-3 mb-2">
          {hasWeekly && (
            <button type="button" disabled={busy} onClick={() => act({ type: 'sunday_only' }, "Done. You'll get just the Sunday roundup.")} className="card-interactive p-3 text-left">
              <span className="block text-sm font-semibold text-white">Just the Sunday roundup</span>
              <span className="block text-xs text-fg-muted mt-1">About one email a week</span>
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => act({ type: 'pause' }, 'Paused for a month.')} className="card-interactive p-3 text-left">
            <span className="block text-sm font-semibold text-white">Pause for a month</span>
            <span className="block text-xs text-fg-muted mt-1">Everything starts again by itself</span>
          </button>
        </div>
      )}
      <p className="min-h-[1.5rem] text-sm text-status-open mb-2" aria-live="polite">{saved}</p>

      {members.map((l) => (
        <section key={l.key} className="mb-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-fg-muted mb-2 px-1">{LIST_LABEL[l.key] || l.key}</h2>
          <div className="card px-4">
            {l.topics.map((tp) => {
              const copy = TOPIC_COPY[tp.key];
              const on = tp.on && !state.unsubscribed && !state.pausedUntil;
              return (
                <div key={tp.key} className="flex items-start gap-3 py-4 border-b border-white/[0.06] last:border-b-0">
                  <div className="flex-1">
                    <p className="font-semibold text-white">
                      {copy?.name || tp.key}
                      <span className="ml-2 inline-block align-middle whitespace-nowrap text-[11px] font-semibold text-brand bg-brand-muted px-2 py-0.5 rounded-full">{copy?.freq}</span>
                    </p>
                    <p className="text-sm text-fg-muted mt-1">{copy?.about}</p>
                  </div>
                  <Toggle
                    on={on}
                    label={`${LIST_LABEL[l.key]}: ${copy?.name}`}
                    disabled={busy}
                    onChange={() => act({ type: 'set_topic', topic: tp.key, on: !on }, on ? `${copy?.name} switched off.` : `${copy?.name} switched on.`)}
                  />
                </div>
              );
            })}
          </div>
        </section>
      ))}

      {others.length > 0 && (
        <section className="mb-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-fg-muted mb-2 px-1">More from us</h2>
          <div className="card px-4">
            {others.map((l) => (
              <div key={l.key} className="flex items-start gap-3 py-4 border-b border-white/[0.06] last:border-b-0">
                <div className="flex-1">
                  <p className="font-semibold text-white">{LIST_LABEL[l.key]}</p>
                  <p className="text-sm text-fg-muted mt-1">{LIST_BLURB[l.key] ?? TOPIC_COPY.money.about}</p>
                </div>
                <button type="button" disabled={busy} onClick={() => act({ type: 'join', list: l.key }, `${LIST_LABEL[l.key]} emails switched on.`)} className="flex-none min-h-[44px] text-sm font-semibold text-brand border border-brand/40 rounded-full px-4 py-2 hover:bg-brand-muted">
                  Add
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {!state.unsubscribed && (
        <button
          type="button"
          disabled={busy}
          onClick={() => act({ type: 'unsubscribe_all' }, '')}
          className="w-full mt-2 py-3 rounded-xl border border-score-skip/40 text-score-skip font-semibold hover:bg-score-skip/10 disabled:opacity-60"
        >
          Unsubscribe from everything
        </button>
      )}
      <p className="text-xs text-fg-placeholder text-center mt-4">
        Sign-in codes and account notices still arrive if you have an account. Emails about a single show have their own stop link.
      </p>
    </div>
  );
}
