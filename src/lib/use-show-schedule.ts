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
    // An unknown show is a real answer (schedule: null); a body without currentMonday is not.
    return body && typeof body.currentMonday === 'string' ? body : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * This show's live schedule. `failed` is not "no schedule listed": callers must
 * not fall back to generic curtain times on it, because the show may be dark
 * that day (BRO-9241).
 */
export function useShowSchedule(showId: string): { data: ShowScheduleResponse | null; loading: boolean; failed: boolean } {
  const [result, setResult] = useState<{ showId: string; data: ShowScheduleResponse | null } | null>(null);
  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    loadShowSchedule(showId, controller).then((data) => { if (live) setResult({ showId, data }); });
    return () => { live = false; controller.abort(); };
  }, [showId]);
  const settled = result?.showId === showId;
  const data = settled ? result.data : null;
  return { data, loading: !settled, failed: settled && !data };
}
