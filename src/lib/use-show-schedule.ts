'use client';

import { useEffect, useState } from 'react';
import type { ShowSchedule } from './data-types';

interface ScheduleResponse { schedule: ShowSchedule | null; currentMonday: string }

export function useShowSchedule(showId: string) {
  const [result, setResult] = useState<{ showId: string; data: ScheduleResponse | null } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/show-schedule/${encodeURIComponent(showId)}`, { signal: controller.signal })
      .then(r => r.ok ? r.json() as Promise<ScheduleResponse> : null)
      .catch(() => null)
      .then(data => { if (!controller.signal.aborted) setResult({ showId, data }); });
    return () => controller.abort();
  }, [showId]);
  return { data: result?.showId === showId ? result.data : null, loading: result?.showId !== showId };
}
