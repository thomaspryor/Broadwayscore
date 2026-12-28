'use client';

import { useEffect, useRef, useState } from 'react';
import Chart, { FMT, TONE } from './Chart';
import type { Block, CardData, Cell, ChartData, PillData, Spark, Fmt } from './types';

const PILL = {
  good: 'bg-status-open/30 text-white',
  bad: 'bg-score-skip/40 text-white',
  warn: 'bg-score-tepid/40 text-white',
  flat: 'bg-surface-overlay text-gray-400',
} as const;
export function Pill({ p }: { p: PillData }) {
  return <span className={`inline-block rounded-md px-1.5 py-0.5 text-xs sm:text-[13px] font-semibold whitespace-nowrap ${PILL[p.tone]}`}>{p.t}</span>;
}

const sparkData = (label: string, s: Spark, fmt: Fmt, kind: 'bar' | 'line', band?: [number, number] | null): ChartData => ({ kind, x: s.x, xn: s.xn, series: [{ n: label, d: s.from ? s.d.map((v, i) => (i < (s.from ?? 0) ? null : v)) : s.d, tone: 'c1' }], fmt, label, band });

/** First column wraps, the rest never do; when it still does not fit, it swipes and says so. */
function Table({ head, rows, min }: { head: string[]; rows: Cell[][]; min?: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    setWide(el.scrollWidth > el.clientWidth + 4);
    if (typeof ResizeObserver === 'undefined') return; // old Safari
    const ro = new ResizeObserver(() => setWide(el.scrollWidth > el.clientWidth + 4));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const pad = (i: number) => (i ? 'px-1.5 sm:px-2 last:pr-0 text-right whitespace-nowrap' : 'pr-1.5 sm:pr-2 text-left whitespace-normal min-w-[88px] sm:min-w-[112px]');
  return (
    <div className="mt-2">
      {wide && <p className="text-[13px] text-fg-muted mb-1">Swipe the table sideways for more.</p>}
      <div ref={box} className="overflow-x-auto -mx-4 px-4">
        <table className="w-full border-collapse text-[14.5px] sm:text-[15px] tabular-nums" style={min ? { minWidth: min } : undefined}>
          {head.some(Boolean) && (
            <thead><tr>{head.map((h, i) => <th key={i} scope="col" className={`text-[13px] font-semibold text-fg-muted align-bottom py-1.5 border-b border-surface-elevated ${pad(i)} !whitespace-normal`}>{h}</th>)}</tr></thead>
          )}
          <tbody>
            {rows.map((r, k) => (
              <tr key={k} className="border-b border-white/[0.06] last:border-0">
                {r.map((c, i) => {
                  const o = typeof c === 'string' ? { v: c } : c;
                  const Tag = i ? 'td' : 'th';
                  return (
                    <Tag key={i} scope={i ? undefined : 'row'} className={`py-2 align-top ${pad(i)} ${i ? '' : 'text-white'} ${o.b ? 'font-bold text-white' : 'font-normal'}`}>
                      {o.v}
                      {o.s && <span className="block text-xs sm:text-[13px] text-fg-muted font-normal">{o.s}</span>}
                      {o.p && <span className="block mt-1"><Pill p={o.p} /></span>}
                    </Tag>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ChartBlock({ data }: { data: ChartData }) {
  const f = FMT[data.fmt];
  const rows: Cell[][] = data.x.map((x, i) => [x, ...data.series.map((s) => (s.d[i] == null ? '–' : f(s.d[i] ?? 0)))]).reverse();
  return (
    <div className="mt-2">
      {data.series.length > 1 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm mb-2">
          {data.series.map((s) => <span key={s.n}><i className="inline-block w-[11px] h-[11px] rounded-[3px] mr-1.5 align-[-1px]" style={{ background: TONE[s.tone] }} />{s.n}</span>)}
        </div>
      )}
      <Chart data={data} />
      <details className="mt-1"><summary className="cursor-pointer text-sm text-fg-muted py-3">See the numbers</summary><Table head={[data.xn, ...data.series.map((s) => s.n)]} rows={rows} /></details>
    </div>
  );
}

function Funnel({ steps }: { steps: Extract<Block, { type: 'funnel' }>['steps'] }) {
  return (
    <div>
      {steps.map((s, i) => (
        <div key={s.label} className="py-3.5 border-b border-white/[0.06] last:border-0 md:grid md:grid-cols-[230px_1fr_330px] md:gap-5 md:items-center">
          <div className="flex md:block justify-between items-baseline gap-3">
            <span className="text-white">{s.label}</span>
            <div className="text-right md:text-left shrink-0"><span className="text-[22px] font-bold text-white tabular-nums">{s.now}</span> <span className="text-sm text-fg-muted whitespace-nowrap">was {s.was}</span></div>
          </div>
          <div className="h-2.5 md:h-4 rounded my-2 md:my-0 min-w-[3px]" style={{ width: `${s.width * 100}%`, background: TONE.c1 }} />
          <div className="flex justify-between items-center gap-2.5 text-[15px]">
            <span>{s.text[0] && <b className="text-white">{s.text[0]} </b>}{s.text[1]}{s.pill && <span className="block mt-1"><Pill p={s.pill} /></span>}</span>
            <div className="w-[84px] shrink-0"><Chart spark height={34} data={{ ...sparkData(s.label, s.series, s.fmt, 'line'), label: `${s.label}${i ? ' rate' : ''}, six 28-day periods` }} /></div>
          </div>
        </div>
      ))}
    </div>
  );
}

function BlockView({ b }: { b: Block }) {
  switch (b.type) {
    case 'chart': return <ChartBlock data={b} />;
    case 'table': return <Table head={b.head} rows={b.rows} min={b.min} />;
    case 'funnel': return <Funnel steps={b.steps} />;
    case 'note': return <p className="text-sm text-fg-muted mt-2">{b.text}{b.pill && <> <Pill p={b.pill} /></>}</p>;
    case 'list': return (
      <ul className="grid gap-3.5 mt-3">
        {b.items.map((i) => (
          <li key={i.id} className={`border-l-[3px] pl-3.5 py-0.5 ${b.tone === 'gold' ? 'border-brand' : ''}`} style={b.tone === 'blue' ? { borderColor: TONE.c1 } : undefined}>
            <b className="block text-white text-[17px] leading-snug mb-0.5">{i.title}</b>{i.text}
          </li>
        ))}
      </ul>
    );
    case 'split': return (
      <div className="grid grid-cols-2 gap-2.5 my-3">
        {b.items.map((i, k) => (
          <div key={i.label} className="bg-surface rounded-lg p-3 border-t-[3px]" style={{ borderColor: k ? TONE.c2 : TONE.c1 }}>
            <div className="text-sm text-fg-muted">{i.label}</div>
            <div className="text-[26px] leading-tight font-bold text-white tabular-nums">{i.value}</div>
            <div className="text-sm text-fg-muted">{i.sub}</div>
            <dl className="grid grid-cols-[1fr_auto] gap-x-1.5 gap-y-0.5 text-sm mt-2">
              {i.rows.map(([l, v], j) => <div key={j} className="contents"><dt className="text-fg-muted">{l}</dt><dd className="text-white tabular-nums">{v}</dd></div>)}
            </dl>
          </div>
        ))}
      </div>
    );
    case 'kpi': return (
      <>
        <div className="text-sm leading-tight text-fg-muted min-h-[35px]">{b.label}</div>
        <div className="text-[27px] leading-tight font-bold text-white tabular-nums mt-0.5 mb-1.5">{b.value}</div>
        <Chart spark height={44} data={{ ...sparkData(b.label, b.series, b.fmt, 'bar', b.band), label: `${b.label}, over time` }} />
        <div className="flex flex-wrap gap-1 mt-1.5">{b.pills.map((p) => <Pill key={p.t} p={p} />)}</div>
        {b.lines.map((l) => <div key={l} className="text-[13px] leading-snug text-fg-muted mt-1">{l}</div>)}
      </>
    );
  }
}

export function Card({ c, kpi }: { c: CardData; kpi?: boolean }) {
  return (
    <div id={c.id} className={`card min-w-0 scroll-mt-32 ${kpi ? 'p-3 sm:p-3.5' : `p-4 mb-3.5 break-inside-avoid ${c.wide ? 'md:[column-span:all] md:my-3.5 md:first:mt-0' : ''}`}`}>
      {c.title && <h3 className="text-[17px] leading-snug font-bold text-white">{c.title}</h3>}
      {c.sub && <p className="text-sm text-fg-muted mt-1">{c.sub}</p>}
      {c.blocks.map((b, i) => <BlockView key={i} b={b} />)}
      {c.stale && <p className={`text-sm mt-2 ${kpi ? '' : 'border-t border-white/[0.06] pt-2'} text-white`}>⚠ {c.stale}</p>}
    </div>
  );
}
