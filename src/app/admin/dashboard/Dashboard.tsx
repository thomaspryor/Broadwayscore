'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Card } from './Blocks';
import type { View } from './types';

// It is rebuilt every day, so a page older than this means a day was missed.
const OLD_MS = 30 * 3600 * 1000;
const stamp = (iso: string) => new Date(iso).toLocaleString('en-US', { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export default function Dashboard() {
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [active, setActive] = useState('score');
  const nav = useRef<HTMLElement>(null);

  const load = useCallback(async (refresh = false) => {
    setBusy(true);
    try {
      const r = await fetch(`/api/admin/ceo-dashboard${refresh ? '?refresh=1' : ''}`, { cache: 'no-store' });
      const body = await r.json().catch(() => null);
      if (!r.ok || !body?.sections) throw new Error(body?.error || 'The dashboard did not load.');
      setView(body); setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The dashboard did not load.');
    } finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!view) return;
    const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) setActive(e.target.id); }), { rootMargin: '-130px 0px -70% 0px' });
    view.sections.forEach((s) => { const el = document.getElementById(s.id); if (el) io.observe(el); });
    return () => io.disconnect();
  }, [view]);
  // The numbers arrive after the page, so a link to one section (the emails' buttons) scrolls once they are in.
  const linked = useRef(false);
  useEffect(() => {
    if (!view || linked.current) return;
    linked.current = true;
    const id = window.location.hash.slice(1);
    if (id) document.getElementById(id)?.scrollIntoView();
  }, [view]);
  useEffect(() => {
    const n = nav.current; const a = n?.querySelector<HTMLElement>('[aria-current]');
    if (n && a) n.scrollLeft = a.offsetLeft - n.offsetLeft - 24;
  }, [active]);

  const button = <button type="button" onClick={() => void load(true)} disabled={busy} className="min-h-[44px] px-4 rounded-lg bg-surface-overlay text-white text-sm font-semibold disabled:opacity-60">{busy ? 'Loading…' : 'Try again'}</button>;
  const old = view && Date.now() - Date.parse(view.updated) > OLD_MS;
  return (
    <>
      <header className="mb-3">
        <h1 className="text-[28px] sm:text-[34px] leading-tight font-extrabold text-white">Dashboard</h1>
        {view && <p className="text-[15px] text-fg-muted mt-1.5">{view.sub}</p>}
        {view && <p className="text-[15px] text-fg-muted">Updated {stamp(view.updated)}.</p>}
        {old && <p role="alert" className="card p-3 mt-3 text-white">⚠ This page should refresh every day, and the last update did not arrive. The numbers below are from {stamp(view.updated)}.</p>}
      </header>
      {!view && busy && <div role="status" className="card p-6 text-fg-muted">Loading the numbers…</div>}
      {error && <div role="alert" className="card p-5 flex flex-wrap items-center justify-between gap-3 text-white"><span>{error}</span>{button}</div>}
      {view && (
        <>
          <nav ref={nav} data-sticky-nav aria-label="Sections" className="sticky top-16 z-20 bg-surface border-b border-surface-elevated -mx-4 sm:-mx-6 px-4 sm:px-6 overflow-x-auto whitespace-nowrap scrollbar-hide">
            {view.sections.map((s) => <a key={s.id} href={`#${s.id}`} aria-current={active === s.id ? 'true' : undefined} className={`inline-block py-3 pr-3.5 text-[15px] font-semibold hover:text-brand ${active === s.id ? 'text-brand' : 'text-fg-muted'}`}>{s.nav}</a>)}
          </nav>
          {view.sections.map((s) => (
            <section key={s.id} id={s.id} className="pt-9 scroll-mt-24">
              <h2 className="text-[22px] leading-tight font-bold text-white">{s.title}</h2>
              {s.sub && <p className="text-[15px] text-fg-muted mt-1">{s.sub}</p>}
              {s.kpis && <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5 md:gap-3.5 mt-3.5">{s.kpis.map((c) => <Card key={c.id} c={c} kpi />)}</div>}
              <div className="md:columns-2 gap-3.5 mt-3.5">{s.cards.map((c) => <Card key={c.id} c={c} />)}</div>
            </section>
          ))}
        </>
      )}
    </>
  );
}
