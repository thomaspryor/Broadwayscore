'use client';
import { useState, useRef, useCallback } from 'react';

/** Critic and publication index for site search (BRO-9577). Rows: see people-search-match.js. */
export interface PeopleIndex {
  critics: [string, string, string, number][];
  outlets: [string, string, number][];
}

/**
 * Lazy loader for /data/header-search-people.json, shared by the header search
 * and the browse-page search boxes so there is one implementation. Optional: a
 * failed fetch is retried on the next load() call instead of lasting the session.
 * `settled` flips true once the index has loaded.
 */
export function usePeopleIndex() {
  const [people, setPeople] = useState<PeopleIndex | null>(null);
  const [settled, setSettled] = useState(false);
  const stateRef = useRef<'idle' | 'loading' | 'done'>('idle');

  const load = useCallback(async () => {
    if (stateRef.current !== 'idle') return;
    stateRef.current = 'loading';
    try {
      const r = await fetch('/data/header-search-people.json');
      const j = r.ok ? await r.json() : null;
      if (j && Array.isArray(j.critics) && Array.isArray(j.outlets)) {
        setPeople(j);
        stateRef.current = 'done';
        setSettled(true);
        return;
      }
    } catch { /* fall through to retry */ }
    stateRef.current = 'idle';
  }, []);

  return { people, settled, load };
}
