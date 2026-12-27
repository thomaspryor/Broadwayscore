import React, { useLayoutEffect, useRef, useState } from 'react';
import { StatusBadge } from '@/components/show-cards';
import { OPTIONAL_STATUS, showStatusPill, statusPillFits } from '@/lib/hero-status-pill';

// Pills, then status last; NOW PLAYING drops when it would start a 2nd line (owner 2026-12-11). Marker = where it would start.
export default function HeroPillRow({ status, children }: { status: string; children: React.ReactNode }) {
  const optional = status === OPTIONAL_STATUS;
  const rowRef = useRef<HTMLDivElement>(null), markerRef = useRef<HTMLSpanElement>(null), probeRef = useRef<HTMLSpanElement>(null);
  const [fits, setFits] = useState(false);
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!optional || !row) return;
    const measure = () => {
      if (!markerRef.current || !probeRef.current) return;
      const box = row.getBoundingClientRect(); // + 6 = the gap-1.5 before the status pill
      setFits(statusPillFits(box.width, markerRef.current.getBoundingClientRect().left - box.left + 6, probeRef.current.getBoundingClientRect().width));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure); ro.observe(row);
    return () => ro.disconnect();
  }, [optional]);
  const shown = showStatusPill(status, fits);
  return (
    <div ref={rowRef} className="relative flex flex-wrap items-center gap-1.5" data-testid="hero-pill-row">
      {children}
      {optional && <span ref={markerRef} aria-hidden="true" className="w-0 h-px -ml-1.5" />}
      <span ref={optional ? probeRef : undefined} aria-hidden={!shown || undefined} data-testid={shown ? 'hero-status-pill' : undefined}
        className={shown ? 'inline-flex' : 'absolute left-0 top-0 invisible pointer-events-none'}><StatusBadge status={status} /></span>
    </div>
  );
}
