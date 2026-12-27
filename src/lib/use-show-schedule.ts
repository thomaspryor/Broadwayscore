'use client';

import { useEffect, useState } from 'react';
import type { ShowSchedule } from './data-types';

export interface ShowScheduleResponse { schedule: ShowSchedule | null; currentMonday: string }

export const SHOW_SCHEDULE_TIMEOUT_MS = 8000;

/** One show's schedule, or null when it could not be loaded (network, HTTP error, bad body, timeout). */
export async function loadShowSchedule(
  showId: string,
  controller: AbortController = new AbortController(),
  timeoutMs = SHOW_SCHEDULE_TIMEOUT_MS,
): Promise<ShowScheduleResponse | null> {
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(`/api/show-schedule/${encodeURIComponent(showId)}`, { signal: controller.signal });
    if (!r.ok) return null;
    const body = (await r.json()) as ShowScheduleResponse | null;
    // An unknown show is a real answer (schedule: null). Anything incomplete is a
    // failure: read as "no schedule", it would let a generic time be saved.
    if (!body || typeof body.currentMonday !== 'string') return null;
    const complete = body.schedule === null || (!!body.schedule?.weeks && typeof body.schedule.weeks === 'object');
    return complete ? body : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * This show's live schedule. `failed` is not "no schedule listed": callers must
 * not fall back to generic curtain times on it, because the show may be dark
 * that day (BRO-9241). `active` is for panels that stay mounted while closed:
 * reopening one after a failure tries again. So does a new `retryKey` (the
 * picked date) or the connection coming back.
 */
export function useShowSchedule(showId: string, active = true, retryKey = ''): { data: ShowScheduleResponse | null; loading: boolean; failed: boolean } {
  const [result, setResult] = useState<{ showId: string; data: ShowScheduleResponse | null } | null>(null);
  const loaded = result?.showId === showId && !!result.data;
  const failed = result?.showId === showId && !result.data;
  const [reconnects, setReconnects] = useState(0);
  useEffect(() => {
    if (!failed) return;
    const onOnline = () => setReconnects((n) => n + 1);
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [failed]);
  useEffect(() => {
    if (!active || loaded) return;
    let live = true;
    setResult(null); // a retry shows as loading, not as the last failure
    const controller = new AbortController();
    loadShowSchedule(showId, controller).then((data) => { if (live) setResult({ showId, data }); });
    return () => { live = false; controller.abort(); };
  }, [showId, active, loaded, retryKey, reconnects]);
  const settled = result?.showId === showId;
  const data = settled ? result.data : null;
  return { data, loading: !settled, failed };
}
