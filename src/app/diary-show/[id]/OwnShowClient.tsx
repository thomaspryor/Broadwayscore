'use client';
/**
 * The page of a show the reader added by hand (BRO-10232). Its name is private,
 * so it is read here with their own session and never on the server.
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useAuth } from '@/contexts/AuthContext';
import { useToastSafe } from '@/components/ui/Toast';
import OwnShowSheet from '@/components/my-shows/OwnShowSheet';
import { fetchOwnShow, updateOwnShow } from '@/lib/own-shows-store';
import { ownShowToDetail, type OwnShow, type OwnShowFields } from '@/lib/own-shows';
import DiaryShowClient from './DiaryShowClient';

type Loaded = { userId: string; show: OwnShow | null; failed?: boolean };

export default function OwnShowClient({ id }: { id: string }) {
  const { user, loading: authLoading, showSignIn } = useAuth();
  const { showToast } = useToastSafe();
  const userId = user?.id ?? null;
  const [state, setState] = useState<Loaded | null>(null);
  const [editing, setEditing] = useState(false);
  // Only what was read for the person signed in now.
  const loaded = state && state.userId === userId ? state : null;

  const load = useCallback(async (uid: string, isCurrent: () => boolean = () => true) => {
    const next = await fetchOwnShow(id).then(
      (show): Loaded => ({ userId: uid, show }),
      (): Loaded => ({ userId: uid, show: null, failed: true }),
    );
    if (isCurrent()) setState(next);
  }, [id]);

  useEffect(() => {
    if (!userId) return;
    let current = true;
    void load(userId, () => current);
    return () => { current = false; };
  }, [userId, load]);

  if (loaded?.show) {
    const show = loaded.show;
    const save = async (fields: OwnShowFields) => {
      const updated = await updateOwnShow(show.id, fields);
      setState({ userId: loaded.userId, show: updated });
      setEditing(false);
      showToast?.('Show details updated.', 'success');
    };
    return (
      <>
        {/* A name typed by hand stays out of replays and click analytics entirely. */}
        <div className="ph-no-capture">
          <DiaryShowClient show={ownShowToDetail(show)} onEditDetails={() => setEditing(true)} />
        </div>
        {editing && (
          <OwnShowSheet mode="edit" initial={show} submitLabel="Save" onSubmit={save} onClose={() => setEditing(false)} />
        )}
      </>
    );
  }

  const waiting = authLoading || (!!userId && !loaded);
  return (
    <div className="max-w-2xl mx-auto px-4 sm:px-6 pt-6 sm:pt-8 pb-16 min-h-[50vh]">
      <Link href="/my-shows" className="text-sm text-fg-muted hover:text-white transition-colors inline-flex items-center gap-1 mb-4">
        ← My Shows
      </Link>
      {waiting ? (
        <p className="text-sm text-fg-muted" role="status">Loading…</p>
      ) : !userId ? (
        <Message title="Sign in to see this show" body="Shows added by hand are private to the person who added them.">
          <button type="button" onClick={() => showSignIn('rating', 'diary')} className="btn-primary text-sm">Sign in</button>
        </Message>
      ) : loaded?.failed ? (
        <Message title="We couldn't load this show" body="Your diary is safe. Check your connection and try again.">
          <button type="button" onClick={() => { setState(null); void load(userId); }} className="btn-primary text-sm">Try again</button>
        </Message>
      ) : (
        <Message title="Show not found" body="Shows added by hand are private to the person who added them." />
      )}
    </div>
  );
}

function Message({ title, body, children }: { title: string; body: string; children?: React.ReactNode }) {
  return (
    <div className="text-center py-12">
      <h1 className="text-lg font-bold text-white mb-1">{title}</h1>
      <p className="text-sm text-gray-400 mb-4">{body}</p>
      {children}
    </div>
  );
}
