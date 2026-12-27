'use client';

import Link from 'next/link';
import { useCurrentMarket } from '@/hooks/useCurrentMarket';
import { featureFlags } from '@/config/feature-flags';
import { HUB_CITIES } from '@/lib/city-hub';
import TicketGlyph from '@/components/TicketGlyph';

/**
 * "Explore More Theatre" footer cards — reordered by current market.
 * On WE/OWE pages, London markets appear first.
 * On Broadway/OB pages, NYC markets appear first.
 */
export default function FooterExploreCards() {
  const market = useCurrentMarket();
  const isLondon = market === 'west-end' || market === 'off-west-end';

  const obCard = (
    <Link key="ob" href="/off-broadway" className="flex-auto p-3 sm:p-4 rounded-xl border border-white/[0.08] bg-white/[0.02] hover:border-brand/30 hover:bg-brand/[0.03] transition-colors text-center group">
      <div className="text-xl mb-1">&#127914;</div>
      <div className="text-sm font-bold text-white group-hover:text-brand transition-colors whitespace-nowrap">
        <span className="sm:hidden">Off-B&rsquo;way</span>
        <span className="hidden sm:inline">Off-Broadway</span>
      </div>
      <div className="text-[10px] text-fg-muted">NYC</div>
    </Link>
  );

  const weCard = (
    <Link key="we" href="/west-end" className="flex-auto p-3 sm:p-4 rounded-xl border border-white/[0.08] bg-white/[0.02] hover:border-pink-400/30 hover:bg-pink-400/[0.03] transition-colors text-center group">
      <div className="text-xl mb-1">&#127468;&#127463;</div>
      <div className="text-sm font-bold text-white group-hover:text-pink-400 transition-colors whitespace-nowrap">West End</div>
      <div className="text-[10px] text-fg-muted">London</div>
    </Link>
  );

  const oweCard = (
    <Link key="owe" href="/off-west-end" className="flex-auto p-3 sm:p-4 rounded-xl border border-white/[0.08] bg-white/[0.02] hover:border-violet-400/30 hover:bg-violet-400/[0.03] transition-colors text-center group">
      <div className="text-xl mb-1"><TicketGlyph /></div>
      <div className="text-sm font-bold text-white group-hover:text-violet-400 transition-colors whitespace-nowrap">
        <span className="sm:hidden">Off-W.End</span>
        <span className="hidden sm:inline">Off-West End</span>
      </div>
      <div className="text-[10px] text-fg-muted">London</div>
    </Link>
  );

  const ukCard = (
    <Link key="uk" href="/browse/beyond-london" className="flex-auto p-3 sm:p-4 rounded-xl border border-white/[0.08] bg-white/[0.02] hover:border-teal-400/30 hover:bg-teal-400/[0.03] transition-colors text-center group">
      <div className="text-xl mb-1">&#127963;</div>
      <div className="text-sm font-bold text-white group-hover:text-teal-400 transition-colors whitespace-nowrap">
        <span className="sm:hidden">UK Reg.</span>
        <span className="hidden sm:inline">UK Regional</span>
      </div>
      <div className="text-[10px] text-fg-muted">Beyond London</div>
    </Link>
  );

  // One card per launched registry city (data/city-hubs.json, BRO-6833).
  const cityCards = Object.entries(HUB_CITIES).map(([slug, hub]) => (
    <Link key={slug} href={`/tours/${slug}`} className="flex-auto p-3 sm:p-4 rounded-xl border border-white/[0.08] bg-white/[0.02] hover:border-sky-400/30 hover:bg-sky-400/[0.03] transition-colors text-center group">
      <div className="text-xl mb-1">{hub.emoji}</div>
      <div className="text-sm font-bold text-white group-hover:text-sky-400 transition-colors whitespace-nowrap">{hub.cardLabel}</div>
      <div className="text-[10px] text-fg-muted">{hub.short} Theater</div>
    </Link>
  ));
  const operaCard = (
    <Link key="opera" href="/opera" className="flex-auto p-3 sm:p-4 rounded-xl border border-white/[0.08] bg-white/[0.02] hover:border-[#e0485f]/30 hover:bg-[#e0485f]/[0.03] transition-colors text-center group">
      <div className="text-xl mb-1">&#127914;</div>
      <div className="text-sm font-bold text-white group-hover:text-[#f0627a] transition-colors whitespace-nowrap">Opera</div>
      <div className="text-[10px] text-fg-muted">Met Opera</div>
    </Link>
  );

  return (
    <div className="mb-8 pb-8 border-b border-white/5">
      <h4 className="text-xs font-bold text-fg-muted uppercase tracking-wider mb-3">Explore More Theatre</h4>
      <div className="flex gap-2 sm:gap-3 flex-wrap">
        {isLondon ? <>{weCard}{oweCard}{featureFlags.regional && ukCard}{obCard}{featureFlags.regional && cityCards}{operaCard}</> : <>{obCard}{weCard}{oweCard}{featureFlags.regional && ukCard}{featureFlags.regional && cityCards}{operaCard}</>}
      </div>
    </div>
  );
}
