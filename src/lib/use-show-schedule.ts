'use client';

import { useEffect, useState } from 'react';
import type { ShowSchedule } from './data-types';

interface ScheduleResponse { schedule: ShowSchedule | null; currentMonday: string }

export function useShowSchedule(showId: string) {
  const [result, setResult] = useState<{ showId: string; data: ScheduleResponse | null } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    // A stalled request must not leave the showtime slots disabled forever.
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 8000);
    fetch(`/api/show-schedule/${encodeURIComponent(showId)}`, { signal: controller.signal })
      .then(r => r.ok ? r.json() as Promise<ScheduleResponse> : null)
      .catch(() => null)
      .then(data => { clearTimeout(timer); if (!controller.signal.aborted || timedOut) setResult({ showId, data: timedOut ? null : data }); });
    return () => { clearTimeout(timer); controller.abort(); };
  }, [showId]);
  return { data: result?.showId === showId ? result.data : null, loading: result?.showId !== showId };
}
