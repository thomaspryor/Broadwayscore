'use client';

import { useCallback, useEffect, useState } from 'react';
import { featureFlags } from '@/config/feature-flags';
import { useAuth } from '@/contexts/AuthContext';
import { getSupabaseClient } from '@/lib/supabase';
import Modal from '@/components/show-cards/Modal';
import { MissingReviewModal } from './CriticRequestModals';
import CriticProfileEditor, { type EditableProfile } from './CriticProfileEditor';
import { reachPhrase } from '@/lib/critic-reach';
import { safeReplaceState } from '@/lib/safe-replace-state';

// BRO-6895: the "Are you X? Claim this page" prompt and the owner's edit entry.
// Reads nothing about scores; it only moves a request to /api/critics/*.

type Me =
  | { state: 'loading' | 'signed-out' | 'none' | 'pending' | 'unavailable' }
  | { state: 'owner'; profile: EditableProfile | null; notifyOpeningNight: boolean; views30?: number; reachPeople?: number | null };

export async function accessToken(): Promise<string | null> {
  const client = await getSupabaseClient();
  const { data } = (await client?.auth.getSession()) ?? { data: { session: null } };
  return data.session?.access_token ?? null;
}

const inputClasses = 'w-full px-3 py-2.5 bg-surface-overlay border border-white/10 rounded-lg text-white placeholder:text-fg-muted focus:ring-2 focus:ring-brand focus:border-transparent';
const btnPrimary = 'px-4 py-2 bg-cta text-white text-shadow-cta text-sm font-semibold rounded-lg hover:bg-cta-hover transition-colors disabled:opacity-50';

/**
 * Dev-only preview of the owner view (`?devCriticOwner=1` on `next dev`), for
 * screenshots without a real account. Compiled out of production builds.
 */
function devOwnerPreview(): { reachPeople: number | null } | null {
  if (process.env.NODE_ENV === 'production') return null;
  try {
    const q = new URLSearchParams(window.location.search);
    return q.get('devCriticOwner') === '1' ? { reachPeople: q.has('devReach') ? Number(q.get('devReach')) : null } : null;
  } catch { return null; }
}

/** Dev-only `?devCriticSignedIn=1`: preview the signed-in, not-yet-owner states (invite confirm step). */
function devSignedInPreview(): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  try { return new URLSearchParams(window.location.search).get('devCriticSignedIn') === '1'; } catch { return false; }
}

/** `?invite=<token>` from an owner's invite link (BRO-7087); checked on the server. */
const INVITE_KEY = (slug: string) => `bwsc-critic-invite:${slug}`;

/**
 * The invite token is a bearer credential: take it out of the address bar on
 * arrival (history, screenshots, analytics) and keep it for this tab only.
 */
function readInvite(slug: string): string | null {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('invite');
    if (fromUrl && fromUrl.length <= 200) {
      try { sessionStorage.setItem(INVITE_KEY(slug), fromUrl); } catch { /* private mode */ }
      dropInviteParam();
      return fromUrl;
    }
    const kept = sessionStorage.getItem(INVITE_KEY(slug));
    return kept && kept.length <= 200 ? kept : null;
  } catch { return null; }
}

function forgetInvite(slug: string) {
  try { sessionStorage.removeItem(INVITE_KEY(slug)); } catch { /* ignore */ }
  dropInviteParam();
}

function dropInviteParam() {
  try {
    const u = new URL(window.location.href);
    u.searchParams.delete('invite');
    safeReplaceState(u.pathname + u.search + u.hash, window.history.state, { immediate: true });
  } catch { /* old browsers keep the param; harmless */ }
}

export default function CriticClaimPanel({ slug, name, outlet, claimed, reviewOptions, onOwnerChange, onFlag }: {
  slug: string;
  name: string;
  outlet: string;
  claimed: boolean;
  reviewOptions: { key: string; label: string }[];
  /** Told whether the signed-in account owns this page (gates per-review "Flag a problem"). */
  onOwnerChange?: (isOwner: boolean) => void;
  /** Opens "Flag a problem" with no review chosen yet. */
  onFlag?: () => void;
}) {
  const { user, loading, isAuthenticated, showSignIn } = useAuth();
  const [me, setMe] = useState<Me>({ state: 'loading' });
  const [claimOpen, setClaimOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [claimsOff, setClaimsOff] = useState(false);
  const [invite, setInvite] = useState<string | null>(null);
  const [inviteState, setInviteState] = useState<'idle' | 'working' | 'error'>('idle');
  const [inviteGo, setInviteGo] = useState(false);
  const [inviteError, setInviteError] = useState('');
  useEffect(() => { setInvite(readInvite(slug)); }, [slug]);
  useEffect(() => {
    fetch('/api/critics/status').then((r) => (r.ok ? r.json() : null)).then((j) => { if (j?.claimsDisabled) setClaimsOff(true); }).catch(() => {});
  }, []);

  const refresh = useCallback(async () => {
    const token = await accessToken();
    if (!token) { setMe({ state: 'signed-out' }); return; }
    try {
      const res = await fetch(`/api/critics/me?slug=${encodeURIComponent(slug)}`, { headers: { Authorization: `Bearer ${token}` } });
      setMe(res.ok ? await res.json() : { state: 'signed-out' });
    } catch { setMe({ state: 'unavailable' }); }
  }, [slug]);

  useEffect(() => {
    const dev = devOwnerPreview();
    if (dev) { setMe({ state: 'owner', profile: null, notifyOpeningNight: false, reachPeople: dev.reachPeople }); return; }
    if (devSignedInPreview()) { setMe({ state: 'none' }); return; }
    if (loading) return;
    if (!isAuthenticated) { setMe({ state: 'signed-out' }); return; }
    refresh();
  }, [loading, isAuthenticated, refresh]);

  // BRO-7087: signed in with an invite link -> the person confirms, then takes over the page.
  // Never automatic: someone who opens a forwarded link while signed in must not take a page by accident.
  useEffect(() => {
    if (!invite) return;
    if (me.state === 'owner') { forgetInvite(slug); setInvite(null); return; }
    if (!inviteGo || (me.state !== 'none' && me.state !== 'pending') || inviteState !== 'idle') return;
    setInviteState('working');
    (async () => {
      const fail = (msg: string) => { forgetInvite(slug); setInviteState('error'); setInviteError(msg); };
      try {
        const token = await accessToken();
        if (!token) { setInviteState('idle'); setInviteGo(false); setMe({ state: 'signed-out' }); return; }
        const res = await fetch('/api/critics/accept-invite', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ slug, token: invite }),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) { fail(j.error || 'Something went wrong. Please open the link again.'); return; }
        forgetInvite(slug);
        setInvite(null);
        await refresh();
      } catch { fail('Something went wrong. Please open the link again.'); }
    })();
  }, [invite, inviteGo, me.state, inviteState, slug, refresh]);

  const isOwner = me.state === 'owner';
  useEffect(() => { onOwnerChange?.(isOwner); }, [isOwner, onOwnerChange]);

  if (!featureFlags.userAccounts) return null;

  if (me.state === 'owner') {
    const reach = reachPhrase(me.reachPeople);
    return (
      <>
        <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-brand/30 bg-brand/10 px-4 py-3 text-sm">
          <span className="text-white">This is your page. Scores and reviews come from your published work and can&apos;t be edited here.</span>
          <button type="button" onClick={() => setEditOpen(true)} className={btnPrimary}>Edit your page</button>
        </div>
        {reach && <p className="mb-4 -mt-2 text-sm text-gray-300">{reach}. <span className="text-fg-muted">Only you can see this.</span></p>}
        <div className="mb-4 -mt-2 flex flex-wrap gap-x-5 gap-y-1 text-sm">
          <button type="button" onClick={() => setAddOpen(true)} className="text-brand hover:underline">Missing a review? Tell us</button>
          {onFlag && <button type="button" onClick={onFlag} className="text-brand hover:underline">Flag a problem</button>}
        </div>
        <MissingReviewModal open={addOpen} onClose={() => setAddOpen(false)} slug={slug} criticName={name} outlet={outlet} />
        <CriticProfileEditor
          open={editOpen} onClose={() => setEditOpen(false)} slug={slug} profile={me.profile}
          notifyOpeningNight={me.notifyOpeningNight} views30={me.views30 ?? 0} reviewOptions={reviewOptions}
          onSaved={() => { setEditOpen(false); refresh(); window.location.reload(); }}
        />
      </>
    );
  }
  if (invite) {
    const first = name.trim().split(/\s+/)[0] || name; // critic-invite.ts firstName pulls in node crypto
    if (me.state === 'signed-out') {
      return (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-brand/50 bg-brand/10 px-4 py-3 text-sm">
          <span className="text-white"><strong>Welcome, {first}.</strong> <span className="text-fg-muted">Sign in to take over your page.</span></span>
          <button type="button" onClick={() => showSignIn('critic', 'critic_invite', { returnTo: `/critics/${slug}` })} className={btnPrimary}>Sign in</button>
        </div>
      );
    }
    if (inviteState === 'error' || me.state === 'unavailable' || claimsOff) {
      return <div role="alert" className="mb-4 rounded-lg border border-white/10 bg-surface-raised px-4 py-3 text-sm text-white">{inviteError || 'Invites are not available right now. Please try again later.'}</div>;
    }
    if (!inviteGo && (me.state === 'none' || me.state === 'pending')) {
      return (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-brand/50 bg-brand/10 px-4 py-3 text-sm">
          <span className="text-white"><strong>Welcome, {first}.</strong> <span className="text-fg-muted">Take over this page{user?.email ? ` as ${user.email}` : ''}?</span></span>
          <button type="button" onClick={() => setInviteGo(true)} className={btnPrimary}>Take over my page</button>
        </div>
      );
    }
    return <div className="mb-4 rounded-lg border border-brand/30 bg-brand/10 px-4 py-3 text-sm text-white">Welcome, {first}. Setting up your page…</div>;
  }
  if (claimed) return null;
  if (me.state === 'pending') {
    return <div className="mb-4 rounded-lg border border-white/10 bg-surface-raised px-4 py-3 text-sm text-fg-muted">Thanks, we have your request for this page. We&apos;ll be in touch by email.</div>;
  }
  if (me.state === 'unavailable' || claimsOff) return null;

  const start = () => {
    if (!isAuthenticated) { showSignIn('critic', 'critic_claim', { returnTo: `/critics/${slug}` }); return; }
    setClaimOpen(true);
  };

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-brand/50 bg-brand/10 px-4 py-3 text-sm">
        <span className="text-white"><strong>Are you {name}?</strong> <span className="text-fg-muted">Add a photo, bio and links to this page.</span></span>
        <button type="button" onClick={start} className={btnPrimary}>Claim this page</button>
      </div>
      <ClaimModal open={claimOpen} onClose={() => setClaimOpen(false)} slug={slug} name={name} defaultEmail={user?.email || ''} onDone={() => setMe({ state: 'pending' })} />
    </>
  );
}

function ClaimModal({ open, onClose, slug, name, defaultEmail, onDone }: {
  open: boolean; onClose: () => void; slug: string; name: string; defaultEmail: string; onDone: () => void;
}) {
  const [email, setEmail] = useState(defaultEmail);
  const [workUrl, setWorkUrl] = useState('');
  const [socials, setSocials] = useState<{ platform: string; value: string }[]>([{ platform: 'instagram', value: '' }]);
  const [note, setNote] = useState('');
  const [gotcha, setGotcha] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  useEffect(() => { if (defaultEmail) setEmail((e) => e || defaultEmail); }, [defaultEmail]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const token = await accessToken();
      if (!token) { setError('Please sign in again.'); return; }
      const res = await fetch('/api/critics/claim', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ slug, contactEmail: email, socials, workUrl, note, _gotcha: gotcha }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { setError(j.error || 'Something went wrong. Please try again.'); return; }
      setSent(true); onDone();
    } catch { setError('Something went wrong. Please try again.'); } finally { setBusy(false); }
  }

  return (
    <Modal isOpen={open} onClose={onClose} maxWidth="md" ariaLabel={`Claim ${name}'s page`}>
      <div className="p-6">
        {sent ? (
          <>
            <h2 className="text-lg font-bold text-white mb-2">Request sent</h2>
            <p className="text-fg-muted text-sm mb-4">We&apos;ll be in touch by email.</p>
            <button type="button" onClick={onClose} className={btnPrimary}>Close</button>
          </>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <h2 className="text-lg font-bold text-white">Claim {name}&apos;s page</h2>
            <div>
              <label htmlFor="claim-email" className="block text-sm font-medium text-gray-200 mb-1">Best email to reach you</label>
              <input id="claim-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className={inputClasses} />
            </div>
            <div aria-hidden="true" style={{ position: 'absolute', left: '-9999px', width: 1, height: 1, overflow: 'hidden' }}>
              <label htmlFor="claim-website-hp">Leave this empty</label>
              <input id="claim-website-hp" type="text" tabIndex={-1} autoComplete="off" value={gotcha} onChange={(e) => setGotcha(e.target.value)} />
            </div>
            <fieldset>
              <legend className="block text-sm font-medium text-gray-200 mb-1">Your main social account (at least one)</legend>
              {socials.map((s, i) => (
                <div key={i} className="flex gap-2 mb-2">
                  <select aria-label={`Platform ${i + 1}`} value={s.platform} onChange={(e) => setSocials((all) => all.map((x, j) => (j === i ? { ...x, platform: e.target.value } : x)))} className={inputClasses + ' !w-auto'}>
                    {['instagram', 'x', 'bluesky', 'threads', 'tiktok', 'linkedin', 'facebook'].map((p) => <option key={p} value={p}>{p === 'x' ? 'X' : p.charAt(0).toUpperCase() + p.slice(1)}</option>)}
                  </select>
                  <input aria-label={`Social link ${i + 1}`} id={`claim-social-${i}`} type="text" required={i === 0} value={s.value} onChange={(e) => setSocials((all) => all.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} placeholder="@handle or link" className={inputClasses} />
                </div>
              ))}
              {socials.length < 3 && (
                <button type="button" onClick={() => setSocials((all) => [...all, { platform: 'x', value: '' }])} className="text-sm text-brand hover:underline">Add another account</button>
              )}
              <p className="text-xs text-fg-muted mt-1">We&apos;ll message you there or by email to confirm it&apos;s you.</p>
            </fieldset>
            <div>
              <label htmlFor="claim-url" className="block text-sm font-medium text-gray-200 mb-1">Where can we see your work? (optional)</label>
              <input id="claim-url" type="url" value={workUrl} onChange={(e) => setWorkUrl(e.target.value)} placeholder="Outlet author page or website" className={inputClasses} />
            </div>
            <div>
              <label htmlFor="claim-note" className="block text-sm font-medium text-gray-200 mb-1">Anything else (optional)</label>
              <textarea id="claim-note" rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} className={inputClasses} />
            </div>
            {error && <p role="alert" className="text-sm text-score-skip">{error}</p>}
            <div className="flex items-center gap-3">
              <button type="submit" disabled={busy} className={btnPrimary}>{busy ? 'Sending…' : 'Send request'}</button>
              <span className="text-xs text-fg-muted">We&apos;ll be in touch by email.</span>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
