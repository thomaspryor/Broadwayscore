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
// One copy per page: the header search and the browse-page strip share it.
let cached: PeopleIndex | null = null;
let inflight: Promise<PeopleIndex | null> | null = null;

function fetchPeople(): Promise<PeopleIndex | null> {
  if (cached) return Promise.resolve(cached);
  if (!inflight) {
    inflight = fetch('/data/header-search-people.json')
      .then(r => (r.ok ? r.json() : null))
      .then(j => { if (j && Array.isArray(j.critics) && Array.isArray(j.outlets)) { cached = j; return cached; } return null; })
      .catch(() => null)
      .finally(() => { inflight = null; });
  }
  return inflight;
}

export function usePeopleIndex() {
  const [people, setPeople] = useState<PeopleIndex | null>(null);
  const [settled, setSettled] = useState(false);
  const stateRef = useRef<'idle' | 'loading' | 'done'>('idle');

  const load = useCallback(async () => {
    if (stateRef.current !== 'idle') return;
    stateRef.current = 'loading';
    const j = await fetchPeople();
    if (j) {
      setPeople(j);
      stateRef.current = 'done';
      setSettled(true);
      return;
    }
    stateRef.current = 'idle';
  }, []);

  return { people, settled, load };
}
