'use client';

/**
 * "What critics/audiences loved / Common gripes / Where critics split" lists
 * inside the Critic and Audience Scorecard cards (BRO-9266). Open shows only,
 * as a trial: a one-time `show_take_viewed` event per list tells us whether
 * readers reach them (owner, 2026-12-13).
 */
import { useEffect, useRef } from 'react';
import type { TakeView } from '@/lib/show-takes-view';

const MARK_CLASS: Record<string, string> = { '+': 'text-status-open', '−': 'text-score-skip', '±': 'text-score-tepid' };

export default function TakeLists({ view, showId, className = '' }: { view: TakeView; showId: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((entries) => {
      if (!entries.some(e => e.isIntersecting)) return;
      io.disconnect();
      try {
        (window as unknown as { posthog?: { capture: (e: string, p?: Record<string, unknown>) => void } })
          .posthog?.capture('show_take_viewed', { kind: view.kind, show_id: showId });
      } catch { /* analytics must never break the page */ }
    }, { threshold: 0.5 });
    io.observe(el);
    return () => io.disconnect();
  }, [view.kind, showId]);

  // Audience: loved and gripes side by side on wide screens (owner-approved v2).
  const grid = view.kind === 'audience' ? 'sm:grid-cols-2 sm:gap-x-8' : '';
  return (
    <div ref={ref} className={`grid gap-y-3 ${grid} ${className}`} data-testid={`take-${view.kind}`}>
      {view.sections.map((s) => (
        <div key={s.kind} className={s.kind === 'split' && view.kind === 'audience' ? 'sm:col-span-2' : ''}>
          <h3 className="text-[11px] font-bold uppercase tracking-[0.12em] text-gray-400 leading-none m-0 mb-1.5">{s.label}</h3>
          {s.rows.length ? (
            <ul className="list-none m-0 p-0">
              {s.rows.map((r) => (
                <li key={r.phrase} className="flex gap-2.5 items-baseline py-[3px]">
                  <span aria-hidden="true" className={`${MARK_CLASS[r.mark]} font-bold w-2.5 flex-none`}>{r.mark}</span>
                  <span className="flex-1 text-[13.5px] leading-snug text-gray-200">{r.phrase}</span>
                  {r.pro || r.con ? (
                    <span className="flex-none sm:flex-initial sm:max-w-[60%] text-xs text-fg-muted text-right leading-snug">
                      <span className="text-status-open" aria-label="liked by">+</span> <Outlets short={r.pro} full={r.proFull} /><br />
                      <span className="text-score-skip" aria-label="not liked by">−</span> <Outlets short={r.con} full={r.conFull} />
                    </span>
                  ) : r.noteFull ? (
                    <span className="flex-none sm:flex-initial sm:max-w-[60%] text-[11px] sm:text-xs text-fg-muted text-right leading-snug"><Outlets short={r.note} full={r.noteFull} /></span>
                  ) : (
                    <span className="flex-none text-[11px] text-fg-muted">{r.note}</span>
                  )}
                </li>
              ))}
            </ul>
          ) : s.empty ? (
            <p className="m-0 pl-5 py-[3px] text-[13px] text-fg-muted">{s.empty}</p>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/** Phones get "NYT +3"; wider screens have room to name every outlet (owner, 2026-12-15). */
function Outlets({ short, full }: { short?: string; full?: string }) {
  if (!full || full === short) return <>{short}</>;
  return (
    <>
      <span className="sm:hidden">{short}</span>
      <span className="hidden sm:inline">{full}</span>
    </>
  );
}
