'use client';

import { useEffect, useCallback, useState, useRef } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { useUserLists } from '@/hooks/useUserLists';
import { useToastSafe } from '@/components/ui/Toast';
import { savePendingAction, getPendingAction, clearPendingAction } from '@/lib/deferred-auth';
import { featureFlags } from '@/config/feature-flags';

interface ShowPageAddToListButtonProps {
  showId: string;
  /** 'hero' matches the redesigned hero's action buttons ("Add to list" on phones, "List" from sm). */
  variant?: 'default' | 'hero';
  /** Hero only: keep "Add to list" and the full column width from sm up (beside the star row). */
  fullLabel?: boolean;
  /** Built-in rows above the custom lists (owner pick "A", 2026-12-10): "Seen it" logs a
   *  viewing with no stars (was the "Seen it? Add without rating" link, BRO-7628), and
   *  "Want to See" mirrors the button beside this one. Omit to show custom lists only. */
  seenIt?: { seen: boolean; onClick: () => void };
  wantToSee?: { on: boolean; onClick: () => void; label?: string };
}

function CheckBox({ checked }: { checked: boolean }) {
  return (
    <span className={`w-4 h-4 rounded border flex-shrink-0 flex items-center justify-center transition-colors ${
      checked ? 'bg-brand border-brand' : 'border-white/20'
    }`}>
      {checked && (
        <svg className="w-3 h-3 text-black" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
        </svg>
      )}
    </span>
  );
}

const TRIGGER_CLASS: Record<NonNullable<ShowPageAddToListButtonProps['variant']>, string> = {
  default: 'inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-all duration-200 bg-surface-overlay border-white/10 text-gray-300 hover:text-white hover:bg-white/10 cursor-pointer',
  hero: 'flex items-center justify-center gap-1.5 h-10 w-full px-2 sm:h-12 sm:px-4 rounded-lg border transition-all bg-white/10 border-white/15 text-white hover:bg-white/15 hover:border-white/25 cursor-pointer whitespace-nowrap',
};

export default function ShowPageAddToListButton({ showId, variant = 'default', fullLabel = false, seenIt, wantToSee }: ShowPageAddToListButtonProps) {
  const { user, isAuthenticated, loading: authLoading, showSignIn } = useAuth();
  const { lists, getLists, addToList, removeFromList, createList } = useUserLists(user?.id || null);
  const { showToast } = useToastSafe();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const hasAutoOpened = useRef(false);
  const [listsReady, setListsReady] = useState(false);

  useEffect(() => {
    if (isAuthenticated && user) {
      getLists().then(() => setListsReady(true));
    }
  }, [isAuthenticated, user, getLists]);

  // Auto-open dropdown after deferred auth (user tapped List before signing in)
  useEffect(() => {
    if (!isAuthenticated || !user || hasAutoOpened.current || !listsReady) return;
    const pending = getPendingAction();
    if (pending?.type === 'add-to-list' && pending.showId === showId) {
      hasAutoOpened.current = true;
      clearPendingAction();
      setOpen(true);
    }
  }, [isAuthenticated, user, listsReady, showId]);

  // Close dropdown on outside click
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setOpen(false);
        setCreating(false);
        setNewName('');
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  // Focus input when creating
  useEffect(() => {
    if (creating && inputRef.current) {
      inputRef.current.focus();
    }
  }, [creating]);

  const handleOpen = useCallback(() => {
    if (!isAuthenticated && !authLoading) {
      savePendingAction({
        type: 'add-to-list',
        showId,
        returnUrl: window.location.pathname,
        timestamp: Date.now(),
      });
      showSignIn('generic', 'show_add_to_list');
      return;
    }
    setOpen(prev => !prev);
  }, [isAuthenticated, authLoading, showId, showSignIn]);

  const isInList = useCallback((listId: string) => {
    const list = lists.find(l => l.id === listId);
    return list?.all_show_ids?.includes(showId) || false;
  }, [lists, showId]);

  const handleToggleList = useCallback(async (listId: string) => {
    setBusy(listId);
    try {
      const inList = isInList(listId);
      if (inList) {
        await removeFromList(listId, showId);
        showToast?.('Removed from list', 'info');
      } else {
        await addToList(listId, showId);
        const listName = lists.find(l => l.id === listId)?.name || 'list';
        showToast?.(<>Added to <a href={`/my-shows?tab=lists&list=${listId}`} className="underline">{listName}</a></>, 'success');
      }
    } catch {
      showToast?.('Failed to update list', 'error');
    } finally {
      setBusy(null);
    }
  }, [showId, isInList, addToList, removeFromList, lists, showToast]);

  const handleCreate = useCallback(async () => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    setBusy('new');
    try {
      const newList = await createList(trimmed);
      if (newList) {
        await addToList(newList.id, showId);
        showToast?.(<>Added to <a href={`/my-shows?tab=lists&list=${newList.id}`} className="underline">{trimmed}</a></>, 'success');
        setCreating(false);
        setNewName('');
      } else {
        // createList swallows its errors and returns null (expired session,
        // list cap) — without this branch the tap fails with zero feedback.
        showToast?.('Failed to create list', 'error');
      }
    } catch {
      showToast?.('Failed to create list', 'error');
    } finally {
      setBusy(null);
    }
  }, [newName, createList, addToList, showId, showToast]);

  if (!featureFlags.userAccounts) return null;

  return (
    <div className="relative" ref={dropdownRef}>
      <button
        type="button"
        onClick={handleOpen}
        className={`${TRIGGER_CLASS[variant]}${variant === 'hero' && !fullLabel ? ' sm:w-auto' : ''}`}
        aria-label="Add to list"
        aria-haspopup="true"
        aria-expanded={open}
      >
        <svg className={variant === 'hero' ? 'w-4 h-4 shrink-0' : 'w-3.5 h-3.5'} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 10h16M4 14h10m-4 4h4m2-2v4m0 0h-4m4 0h4" />
        </svg>
        {variant === 'hero' ? (
          <span className="text-sm font-semibold">
            <span className={fullLabel ? undefined : 'sm:hidden'}>Add to list</span>
            {!fullLabel && <span className="hidden sm:inline">List</span>}
          </span>
        ) : (
          <span className="hidden sm:inline">List</span>
        )}
      </button>

      {open && (
        <div data-popover className="absolute right-0 top-full mt-1 w-64 bg-[#1a1a2e] border border-white/10 rounded-lg shadow-xl z-50 overflow-hidden">
          {/* Header */}
          <div className="px-3 py-2 border-b border-white/10 text-xs font-semibold text-gray-400 uppercase tracking-wider">
            Add to List
          </div>

          {/* Built-in rows: everyone has these, before any custom list. */}
          {(seenIt || wantToSee) && (
            <div className="py-1 border-b border-white/10" data-testid="add-to-list-builtins">
              {seenIt && (
                <button
                  type="button"
                  onClick={() => { setOpen(false); seenIt.onClick(); }}
                  data-testid="add-to-list-seen-it"
                  className="w-full flex items-center gap-2 px-3 py-2 text-left text-sm hover:bg-white/5 transition-colors"
                >
                  {/* An action, not a checkbox: tapping always opens a new viewing. */}
                  <svg className="w-4 h-4 flex-shrink-0 text-brand" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 5v14m-7-7h14" />
                  </svg>
                  <span className="flex flex-col min-w-0">
                    <span className="text-gray-200">Seen it</span>
                    <span className="text-[11px] leading-tight text-fg-muted">
                      {seenIt.seen ? 'Log another viewing' : 'Logs a viewing, no stars needed'}
                    </span>
                  </span>
                </button>
              )}
              {wantToSee && (
                <button
                  type="button"
                  onClick={() => { setOpen(false); wantToSee.onClick(); }}
                  data-testid="add-to-list-want-to-see"
                  aria-pressed={wantToSee.on}
                  className="w-full flex items-center gap-2 px-3 py-2 text-left text-sm hover:bg-white/5 transition-colors"
                >
                  <CheckBox checked={wantToSee.on} />
                  <span className="text-gray-200">{wantToSee.label || 'Want to See'}</span>
                </button>
              )}
            </div>
          )}
          {(seenIt || wantToSee) && lists.length > 0 && (
            <div className="px-3 pt-2 text-[11px] font-semibold text-fg-muted uppercase tracking-wider">Your lists</div>
          )}

          {/* List items */}
          <div className="max-h-48 overflow-y-auto">
            {lists.length === 0 && !creating && !(seenIt || wantToSee) && (
              <div className="px-3 py-3 text-xs text-fg-muted text-center">
                No lists yet
              </div>
            )}
            {lists.map(list => {
              const inList = isInList(list.id);
              const isBusy = busy === list.id;
              return (
                <button
                  key={list.id}
                  type="button"
                  onClick={() => handleToggleList(list.id)}
                  disabled={isBusy}
                  className="w-full flex items-center gap-2 px-3 py-2 text-left text-sm hover:bg-white/5 transition-colors disabled:opacity-50"
                >
                  {/* Checkbox */}
                  <span className={`w-4 h-4 rounded border flex-shrink-0 flex items-center justify-center transition-colors ${
                    inList ? 'bg-brand border-brand' : 'border-white/20'
                  }`}>
                    {inList && (
                      <svg className="w-3 h-3 text-black" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                      </svg>
                    )}
                  </span>
                  <span className="text-gray-200 truncate">{list.name}</span>
                  {list.is_ranked && (
                    <span className="text-xs text-fg-muted ml-auto flex-shrink-0">#</span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Create new */}
          <div className="border-t border-white/10">
            {creating ? (
              <form
                onSubmit={e => { e.preventDefault(); handleCreate(); }}
                className="flex items-center gap-1 px-2 py-1.5"
              >
                <input
                  ref={inputRef}
                  type="text"
                  value={newName}
                  onChange={e => setNewName(e.target.value)}
                  placeholder="List name"
                  maxLength={100}
                  className="flex-1 bg-transparent text-sm text-white placeholder-fg-placeholder outline-none border-b border-white/20 focus:border-brand/50 px-1 py-1"
                />
                <button
                  type="submit"
                  disabled={!newName.trim() || busy === 'new'}
                  className="text-xs text-[#FFD700] hover:text-[#FFD700]/80 disabled:opacity-30 px-1 py-1 font-medium"
                >
                  {busy === 'new' ? '...' : 'Add'}
                </button>
              </form>
            ) : (
              <button
                type="button"
                onClick={() => setCreating(true)}
                className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-400 hover:text-white hover:bg-white/5 transition-colors"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                </svg>
                Create new list
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
