'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ChartData, Fmt } from './types';

const n0 = (v: number) => Math.round(v).toLocaleString('en-US');
export const FMT: Record<Fmt, (v: number) => string> = {
  int: n0,
  dec: (v) => (Math.round(v * 10) / 10).toLocaleString('en-US'),
  usd: (v) => `$${n0(v)}`,
  usd2: (v) => `$${v.toFixed(2)}`,
  pct1: (v) => `${(v * 100).toFixed(1)}%`,
  pct0: (v) => `${(v * 100).toFixed(0)}%`,
};
// Series colors, checked for color blindness on the card surface. They mark a series, never a verdict.
export const TONE = { c1: '#338ced', c2: '#e76624', c3: '#00a888', gray: '#6b7080' } as const;

const NICE = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
function niceMax(m: number) {
  const p = 10 ** Math.floor(Math.log10(m || 1));
  return (NICE.find((k) => k * p >= m) ?? 10) * p;
}
/** A bar rounded at its data end only. */
function barPath(x: number, y: number, w: number, h: number, r: number) {
  const q = Math.min(r, w / 2, h);
  return `M${x} ${y + h}V${y + q}Q${x} ${y} ${x + q} ${y}H${x + w - q}Q${x + w} ${y} ${x + w} ${y + q}V${y + h}Z`;
}

/** Bars, stacked bars or lines, drawn to the card's real width so text never scales. */
export default function Chart({ data, height = 170, spark = false }: { data: ChartData; height?: number; spark?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [tip, setTip] = useState<{ i: number; x: number; y: number } | null>(null);
  const uid = useId();

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return; // old Safari
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // The label is pinned to the screen, so it goes as soon as the page moves under it.
  const shown = tip !== null;
  useEffect(() => {
    if (!shown) return;
    const hide = () => setTip(null);
    window.addEventListener('scroll', hide, { passive: true });
    return () => window.removeEventListener('scroll', hide);
  }, [shown]);

  const { kind, x, series, band } = data;
  const f = FMT[data.fmt];
  const N = x.length;
  const L = spark ? 0 : 44, R = spark ? 4 : 6, T = 8, B = spark ? 4 : 22;
  const iw = Math.max(1, width - L - R), ih = height - T - B;
  const at = (s: ChartData['series'][number], i: number) => s.d[i] ?? 0;
  const tops = x.map((_, i) => (kind === 'stack' ? series.reduce((t, s) => t + at(s, i), 0) : Math.max(0, ...series.map((s) => at(s, i)))));
  const max = niceMax(Math.max(...tops, band ? band[1] : 0, 0));
  const y = (v: number) => T + ih - (v / max) * ih;
  const slot = iw / Math.max(1, N);
  const cx = (i: number) => (kind === 'line' ? L + (N > 1 ? (i * iw) / (N - 1) : iw / 2) : L + slot * (i + 0.5));
  const gap = Math.min(4, slot * 0.25);
  const faded = (i: number) => (data.partialLast && i === N - 1 ? 0.45 : 1);

  const move = useCallback((e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left - L;
    const i = Math.round(kind === 'line' ? px / (iw / Math.max(1, N - 1)) : px / slot - 0.5);
    setTip({ i: Math.max(0, Math.min(N - 1, i)), x: e.clientX, y: r.top });
  }, [L, N, iw, kind, slot]);

  const every = Math.ceil(N / Math.max(1, iw / 58));
  const ticks: number[] = [];
  for (let i = N - 1; i >= 0; i -= every) ticks.push(i);

  return (
    <div ref={box} className="w-full" style={{ height }}>
      {width > 0 && N > 0 && (
        <svg viewBox={`0 0 ${width} ${height}`} className="block w-full overflow-visible touch-pan-y" style={{ height }} role="img" aria-label={data.label} aria-describedby={uid}
          onPointerMove={move} onPointerDown={move} onPointerLeave={() => setTip(null)}>
          {!spark && [0, max / 2, max].map((v) => (
            <g key={v}>
              <line x1={L} x2={width - R} y1={y(v)} y2={y(v)} className="stroke-surface-elevated" />
              <text x={L - 7} y={y(v) + 4} textAnchor="end" className="fill-fg-muted text-[12.5px]">{f(v)}</text>
            </g>
          ))}
          {band && N > 8 && <rect x={cx(N - 9) - slot / 2} width={slot * 9} y={y(band[1])} height={Math.max(2, y(band[0]) - y(band[1]))} className="fill-white" opacity={0.09} />}
          {kind === 'line' && series.map((s) => {
            let on = false;
            const d = s.d.map((v, i) => { if (v == null) { on = false; return ''; } const p = `${on ? 'L' : 'M'}${cx(i).toFixed(1)} ${y(v).toFixed(1)}`; on = true; return p; }).join('');
            const last = s.d[N - 1];
            return (
              <g key={s.n}>
                <path d={d} fill="none" stroke={TONE[s.tone]} strokeWidth={2} strokeLinejoin="round" />
                {last != null && <circle cx={cx(N - 1)} cy={y(last)} r={4} fill={TONE[s.tone]} className="stroke-surface-raised" strokeWidth={2} />}
              </g>
            );
          })}
          {kind === 'stack' && x.map((_, i) => {
            let base = 0;
            return series.map((s, k) => {
              const v = at(s, i);
              if (!v) return null;
              const top = y(base + v), bottom = y(base);
              base += v;
              const isTop = !series.slice(k + 1).some((q) => at(q, i));
              return <path key={`${i}-${s.n}`} d={barPath(cx(i) - slot / 2 + gap / 2, top, slot - gap, Math.max(1, bottom - top - (k ? 2 : 0)), isTop ? 3 : 0)} fill={TONE[s.tone]} opacity={faded(i)} />;
            });
          })}
          {kind === 'bar' && x.map((_, i) => {
            const w = (slot - gap) / series.length;
            return series.map((s, k) => {
              const v = at(s, i);
              return v ? <path key={`${i}-${s.n}`} d={barPath(cx(i) - slot / 2 + gap / 2 + w * k, y(v), Math.max(1, w - (series.length > 1 ? 2 : 0)), Math.max(1, y(0) - y(v)), 3)} fill={TONE[s.tone]} opacity={faded(i)} /> : null;
            });
          })}
          {!spark && ticks.map((i) => {
            const anchor = kind !== 'line' ? 'middle' : i === N - 1 && N > 1 ? 'end' : i === 0 ? 'start' : 'middle';
            return <text key={i} x={anchor === 'end' ? width - R : cx(i)} y={height - 4} textAnchor={anchor} className="fill-fg-muted text-[12.5px]">{x[i]}</text>;
          })}
          {tip && <line x1={cx(tip.i)} x2={cx(tip.i)} y1={T} y2={T + ih} className="stroke-fg-muted" opacity={0.5} />}
        </svg>
      )}
      <span id={uid} className="sr-only">{N > 0 && `${data.xn} ${x[N - 1]}: ${series.map((s) => `${s.n} ${s.d[N - 1] == null ? 'not tracked' : f(at(s, N - 1))}`).join(', ')}`}</span>
      {/* On the body: a card's layout containment would pin a fixed label to the card. */}
      {tip && createPortal(
        <div className="fixed z-[70] pointer-events-none bg-surface-elevated text-white rounded-lg px-3 py-2 text-sm shadow-card max-w-[260px] -translate-y-full" style={{ left: Math.max(8, Math.min(window.innerWidth - 268, tip.x - 90)), top: Math.max(90, tip.y - 6) }}>
          <b>{`${data.xn} ${x[tip.i]}`}{data.partialLast && tip.i === N - 1 ? ' (so far)' : ''}</b>
          {series.map((s) => (
            <div key={s.n}><i className="inline-block w-2.5 h-2.5 rounded-sm mr-1.5" style={{ background: TONE[s.tone] }} />{s.n}: {s.d[tip.i] == null ? 'not tracked' : f(at(s, tip.i))}</div>
          ))}
          {kind === 'stack' && <div>Total: {f(tops[tip.i])}</div>}
        </div>, document.body)}
    </div>
  );
}
