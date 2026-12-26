'use client';

import { Fragment, useState, useRef, useEffect, useCallback } from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import LateLink from '@/components/LateLink';
import { useClickOutside } from '@/hooks/useClickOutside';
import { useCurrentMarket } from '@/hooks/useCurrentMarket';
import { useIsOperaDomain } from '@/hooks/useIsOperaDomain';
import { isOperaShowPath } from '@/lib/opera-show-ids';
import { featureFlags } from '@/config/feature-flags';
import { HUB_CITIES, hubForPath } from '@/lib/city-hub';

interface MarketStats {
  nyc: { openShows: number; theaters: number };
  westEnd: { openShows: number; theaters: number };
  offBroadway?: { openShows: number };
  offWestEnd?: { openShows: number };
  /** UK regional theatre (Beyond London). `shows` = scored productions listed on the page. */
  ukRegional?: { shows: number; openShows: number };
  /** Australian productions (pilot, /browse/australian-theatre). `shows` = scored productions listed on the page. */
  auRegional?: { shows: number; openShows: number };
  /** City hubs keyed by registry slug (data/city-hubs.json, BRO-6833): local productions in the metro. */
  hubs?: Record<string, { shows: number; openShows: number }>;
}

export default function MarketNav({ stats }: { stats: MarketStats }) {
  const pathname = usePathname() || '';
  const marketId = useCurrentMarket(true);
  const isOperaDomain = useIsOperaDomain();
  // An opera show detail page (regardless of domain) should render the Opera
  // pill instead of "Off-Bway" — Met productions are categorized off-broadway
  // for routing only, and surfacing that label embarrasses the site to opera
  // professionals. See Notion 363637c5-416f-8112.
  const isOperaShowPage = isOperaShowPath(pathname);
  // /opera path itself should also trigger Opera branding regardless of domain
  const isOperaPage = pathname === '/opera' || pathname.startsWith('/opera/');
  const [isOpen, setIsOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const isUkRegional = marketId === 'uk-regional';
  const isAustralia = marketId === 'au-regional';
  const activeHub = hubForPath(pathname);
  const isHubPath = (slug: string) => activeHub?.slug === slug;
  // Treat opera show pages as NOT off-broadway / West End / Off-West End for the
  // pill label, even though the URL-derived marketId says so (shared routing
  // convention): ENO and Royal Opera House rows carry -west-end/-off-west-end
  // slugs the same way Met rows carry -off-broadway (owner, 2026-11-08: opera
  // does not count as West End).
  const isWestEnd = (marketId === 'west-end' || isUkRegional) && !isOperaShowPage;
  const isOffWestEnd = marketId === 'off-west-end' && !isOperaShowPage;
  const isOffBroadway = marketId === 'off-broadway' && !isOperaShowPage;
  // Regional (non-NYC US) shows: distinct pill label; dropdown links to the
  // pre-Broadway browse page (no dedicated hub yet).
  const isRegional = marketId === 'regional' && !isAustralia;
  // National tours (BRO-4211): own pill label; dropdown links to the tours browse page.
  // Flag-checked: with the flag off a /show/*-tour-YYYY URL is a 404 and must not read as "Tours".
  // Non-hub tour city pages (any other /tours/<city>) read as Tours too, not Broadway; hub pages name their city instead.
  const isTourCityPath = pathname.startsWith('/tours/') && !activeHub;
  const isTour = (marketId === 'tour' || isTourCityPath) && featureFlags.tour;
  // Don't apply opera domain branding when user has explicitly navigated to
  // another market (off-broadway, west-end, off-west-end, regional). The opera
  // domain flag only matters on opera-specific pages.
  const isExplicitNonOperaMarket = isWestEnd || isOffWestEnd || isOffBroadway || isRegional || isAustralia || isTour || !!activeHub;
  const isOpera = (isOperaDomain || isOperaShowPage || isOperaPage) && !isExplicitNonOperaMarket;
  const isBroadway = !isWestEnd && !isOffWestEnd && !isOffBroadway && !isRegional && !isAustralia && !isTour && !isOpera && !activeHub;
  const currentMarket = isWestEnd || isOffWestEnd ? 'west-end' : 'nyc';

  const logoHref = isOpera ? '/opera' : (isWestEnd || isOffWestEnd ? '/west-end' : '/');

  const closeDropdown = useCallback(() => setIsOpen(false), []);
  useClickOutside(dropdownRef, closeDropdown, isOpen);

  // Close on route change
  useEffect(() => {
    setIsOpen(false);
  }, [pathname]);

  return (
    <div className="flex items-center gap-1 min-[360px]:gap-2 sm:gap-3" ref={dropdownRef}>
      {/* Logo — changes per market AND per domain (operascorecard.com → Opera).
          Opera-domain swap happens client-side after hydration; SSR renders the
          Broadway default so search engines + first-paint stay consistent across
          the shared static export. */}
      {/* ph-no-rageclick: the logo on its own home page is a no-op link, and
          repeat clicks on it were filed as broken UI (BRO-4739). Applies on
          every page, so a broken logo link would not show as rage clicks;
          the build and route checks cover that instead. */}
      {/* No prefetch of the page the visitor is already on (37kB on the homepage, BRO-9800). */}
      <LateLink href={logoHref} prefetch={pathname === logoHref ? false : undefined} className="flex items-center shrink-0 group ph-no-rageclick">
        {isOpera ? (
          <span className="text-xs min-[360px]:text-base min-[390px]:text-lg sm:text-3xl font-extrabold text-white tracking-tight">Opera<span className="bg-gradient-to-r from-[#f0627a] to-[#c4213f] bg-clip-text text-transparent">Scorecard</span></span>
        ) : isWestEnd || isOffWestEnd ? (
          <span className="text-xs min-[360px]:text-base min-[390px]:text-lg sm:text-3xl font-extrabold text-white tracking-tight">WestEnd<span className="bg-gradient-to-r from-pink-400 to-pink-500 bg-clip-text text-transparent">Scorecard</span></span>
        ) : (
          <span className="text-xs min-[360px]:text-base min-[390px]:text-lg sm:text-3xl font-extrabold text-white tracking-tight">Broadway<span className="text-gradient">Scorecard</span></span>
        )}
        <span className="hidden sm:inline text-xs text-gray-400 font-normal align-super ml-0.5">™</span>
      </LateLink>

      {/* Market Pill */}
      <button
        onClick={() => setIsOpen(!isOpen)}
        className={`
          flex items-center gap-1 px-1.5 min-[360px]:px-2 sm:px-2.5 py-1.5 rounded-lg text-xs font-semibold mt-0.5 shrink-0
          border transition-colors whitespace-nowrap
          ${isOpen
            ? 'bg-white/10 border-white/20 text-white'
            : isOpera
              ? 'bg-[#e0485f]/[0.12] border-[#e0485f]/25 text-[#f0627a] hover:bg-[#e0485f]/20'
              : isOffBroadway
                ? 'bg-purple-500/[0.12] border-purple-500/25 text-purple-300 hover:bg-purple-500/20'
                : isOffWestEnd
                  ? 'bg-violet-500/[0.12] border-violet-500/25 text-violet-300 hover:bg-violet-500/20'
                  : isUkRegional || isAustralia
                    ? 'bg-teal-500/[0.12] border-teal-500/25 text-teal-300 hover:bg-teal-500/20'
                  : isRegional
                    ? 'bg-emerald-500/[0.12] border-emerald-500/25 text-emerald-300 hover:bg-emerald-500/20'
                    : isTour || activeHub
                      ? 'bg-sky-500/[0.12] border-sky-500/25 text-sky-300 hover:bg-sky-500/20'
                      : 'bg-white/[0.06] border-white/[0.12] text-gray-300 hover:bg-white/10 hover:text-white'
          }
        `}
        aria-expanded={isOpen}
        aria-haspopup="listbox"
        aria-label="Switch market"
      >
        {isOpera ? 'Opera' : isOffBroadway ? 'Off-Bway' : isOffWestEnd ? 'Off-WE' : isUkRegional ? 'UK Regional' : isAustralia ? 'Australia' : isRegional ? 'Regional' : isTour ? 'Tours' : activeHub ? activeHub.hub.cardLabel : currentMarket === 'nyc' ? 'Broadway' : 'West End'}
        {/* Always visible — below 400px this used to be `hidden`, so the pill
            read as a plain label with no dropdown cue on narrow phones (task
            #78: rage clicks on "Broadway" traced to missing affordance here).
            Shrunk under 400px instead of hidden, to stay inside the same
            width budget that forced the header's right-side gap to 1 (see
            layout.tsx, owner report 2026-07-17). */}
        <svg className={`block w-2.5 h-2.5 min-[400px]:w-3 min-[400px]:h-3 shrink-0 transition-transform ${isOpen ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {/* Dropdown. The header is fixed, so a menu taller than the screen cannot be
          scrolled to: it must cap its own height and scroll inside itself. With
          every launched city hub the menu is ~1,000px tall, which hid Washington DC
          through Boston on phones (owner report 2026-11-17, BRO-7680). 4.5rem = the
          56px top offset + 16px of breathing room. dvh tracks Safari's collapsing
          toolbar; plain vh is the fallback for browsers without dvh.
          tests/unit/market-nav-viewport.test.mjs pins this; tests/e2e/smoke.spec.ts
          opens the menu on phone viewports and taps the last row. */}
      {isOpen && (
        <div
          data-testid="market-menu"
          className="absolute top-14 left-3 right-3 sm:left-auto sm:right-auto sm:w-72 max-h-[calc(100vh-4.5rem)] supports-[height:100dvh]:max-h-[calc(100dvh-4.5rem)] overflow-y-auto overscroll-contain bg-[#1e1e2a] border border-white/10 rounded-xl p-1.5 shadow-2xl z-50"
        >
          <div className="px-3.5 pt-2 pb-1 text-[10px] font-bold uppercase tracking-wider text-fg-muted">New York</div>
          <Link
            href="/"
            className={`flex items-center justify-between px-3.5 py-3 rounded-lg transition-colors ${
              isBroadway ? 'bg-white/[0.06]' : 'hover:bg-white/[0.04]'
            }`}
            onClick={() => setIsOpen(false)}
          >
            <div>
              <div className="text-sm font-semibold text-white">Broadway</div>
              <div className="text-[11px] text-fg-muted">{stats.nyc.openShows} open shows · {stats.nyc.theaters} theaters</div>
            </div>
            {isBroadway && (
              <svg className="w-4 h-4 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              </svg>
            )}
          </Link>
          {stats.offBroadway && (
            <Link
              href="/off-broadway"
              className={`flex items-center justify-between px-3.5 py-3 rounded-lg transition-colors ${
                isOffBroadway ? 'bg-purple-500/[0.10]' : 'hover:bg-white/[0.04]'
              }`}
              onClick={() => setIsOpen(false)}
            >
              <div className="flex items-center gap-2">
                <span className={`w-1.5 h-1.5 rounded-full ${isOffBroadway ? 'bg-purple-400 shadow-[0_0_6px_rgba(168,85,247,0.5)]' : 'bg-purple-500/60'}`} />
                <div>
                  <div className={`text-sm font-semibold ${isOffBroadway ? 'text-purple-200' : 'text-white'}`}>Off-Broadway</div>
                  <div className="text-[11px] text-fg-muted">{stats.offBroadway.openShows} open shows</div>
                </div>
              </div>
              {isOffBroadway && (
                <svg className="w-4 h-4 text-purple-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                </svg>
              )}
            </Link>
          )}
          <Link
            href="/opera"
            className={`flex items-center justify-between px-3.5 py-3 rounded-lg transition-colors ${
              isOpera ? 'bg-[#e0485f]/[0.08]' : 'hover:bg-white/[0.04]'
            }`}
            onClick={() => setIsOpen(false)}
          >
            <div className="flex items-center gap-2">
              <span className={`w-1.5 h-1.5 rounded-full ${isOpera ? 'bg-[#e0485f] shadow-[0_0_6px_rgba(224,72,95,0.5)]' : 'bg-[#e0485f]/60'}`} />
              <div>
                <div className={`flex items-center gap-1.5 text-sm font-semibold ${isOpera ? 'text-[#f7a1b0]' : 'text-white'}`}>
                  OperaScorecard
                  <span className="text-[9px] font-bold uppercase tracking-wider text-[#f0627a]/70 border border-[#f0627a]/30 rounded px-1 py-px">Beta</span>
                </div>
                <div className="text-[11px] text-fg-muted">New York · London</div>
              </div>
            </div>
            {isOpera && (
              <svg className="w-4 h-4 text-[#f0627a]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              </svg>
            )}
          </Link>
          {featureFlags.regional && (
            <Link
              href="/browse/pre-broadway-out-of-town-shows"
              className={`flex items-center justify-between px-3.5 py-3 rounded-lg transition-colors ${
                isRegional ? 'bg-emerald-500/[0.10]' : 'hover:bg-white/[0.04]'
              }`}
              onClick={() => setIsOpen(false)}
            >
              <div className="flex items-center gap-2">
                <span className={`w-1.5 h-1.5 rounded-full ${isRegional ? 'bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.5)]' : 'bg-emerald-500/60'}`} />
                <div>
                  <div className={`text-sm font-semibold ${isRegional ? 'text-emerald-200' : 'text-white'}`}>Pre-Broadway</div>
                  <div className="text-[11px] text-fg-muted">Out-of-town tryouts · US regional</div>
                </div>
              </div>
              {isRegional && (
                <svg className="w-4 h-4 text-emerald-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                </svg>
              )}
            </Link>
          )}
          {featureFlags.tour && (
            <Link
              href="/browse/broadway-national-tours"
              className={`flex items-center justify-between px-3.5 py-3 rounded-lg transition-colors ${
                isTour ? 'bg-sky-500/[0.10]' : 'hover:bg-white/[0.04]'
              }`}
              onClick={() => setIsOpen(false)}
            >
              <div className="flex items-center gap-2">
                <span className={`w-1.5 h-1.5 rounded-full ${isTour ? 'bg-sky-400 shadow-[0_0_6px_rgba(56,189,248,0.5)]' : 'bg-sky-500/60'}`} />
                <div>
                  <div className={`text-sm font-semibold ${isTour ? 'text-sky-200' : 'text-white'}`}>National Tours</div>
                  <div className="text-[11px] text-fg-muted">Touring shows, scored city by city</div>
                </div>
              </div>
              {isTour && (
                <svg className="w-4 h-4 text-sky-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                </svg>
              )}
            </Link>
          )}
          <div className="h-px bg-white/[0.06] mx-2 my-1" />
          <div className="px-3.5 pt-1 pb-1 text-[10px] font-bold uppercase tracking-wider text-fg-muted">London</div>
          <Link
            href="/west-end"
            className={`flex items-center justify-between px-3.5 py-3 rounded-lg transition-colors ${
              isWestEnd && !isUkRegional ? 'bg-white/[0.06]' : 'hover:bg-white/[0.04]'
            }`}
            onClick={() => setIsOpen(false)}
          >
            <div>
              <div className="text-sm font-semibold text-white">West End</div>
              <div className="text-[11px] text-fg-muted">{stats.westEnd.openShows} open shows · {stats.westEnd.theaters} theaters</div>
            </div>
            {isWestEnd && !isUkRegional && (
              <svg className="w-4 h-4 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              </svg>
            )}
          </Link>
          {stats.offWestEnd && (
            <Link
              href="/off-west-end"
              className={`flex items-center justify-between px-3.5 py-3 rounded-lg transition-colors ${
                isOffWestEnd ? 'bg-violet-500/[0.10]' : 'hover:bg-white/[0.04]'
              }`}
              onClick={() => setIsOpen(false)}
            >
              <div className="flex items-center gap-2">
                <span className={`w-1.5 h-1.5 rounded-full ${isOffWestEnd ? 'bg-violet-400 shadow-[0_0_6px_rgba(139,92,246,0.5)]' : 'bg-violet-500/60'}`} />
                <div>
                  <div className={`text-sm font-semibold ${isOffWestEnd ? 'text-violet-200' : 'text-white'}`}>Off-West End</div>
                  <div className="text-[11px] text-fg-muted">{stats.offWestEnd.openShows} open shows</div>
                </div>
              </div>
              {isOffWestEnd && (
                <svg className="w-4 h-4 text-violet-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                </svg>
              )}
            </Link>
          )}
          {featureFlags.regional && stats.ukRegional && stats.ukRegional.shows > 0 && (
            <Link
              href="/browse/beyond-london"
              className={`flex items-center justify-between px-3.5 py-3 rounded-lg transition-colors ${
                isUkRegional ? 'bg-teal-500/[0.10]' : 'hover:bg-white/[0.04]'
              }`}
              onClick={() => setIsOpen(false)}
            >
              <div className="flex items-center gap-2">
                <span className={`w-1.5 h-1.5 rounded-full ${isUkRegional ? 'bg-teal-400 shadow-[0_0_6px_rgba(45,212,191,0.5)]' : 'bg-teal-500/60'}`} />
                <div>
                  <div className={`text-sm font-semibold ${isUkRegional ? 'text-teal-200' : 'text-white'}`}>UK Regional</div>
                  <div className="text-[11px] text-fg-muted">Beyond London · {stats.ukRegional.shows} scored shows</div>
                </div>
              </div>
              {isUkRegional && (
                <svg className="w-4 h-4 text-teal-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                </svg>
              )}
            </Link>
          )}
          {featureFlags.regional && Object.entries(HUB_CITIES).map(([slug, hub]) => {
            const hubStats = stats.hubs?.[slug];
            const isHub = isHubPath(slug);
            if ((!hubStats || hubStats.shows <= 0) && !isHub) return null;
            return (
              <Fragment key={slug}>
                <div className="h-px bg-white/[0.06] mx-2 my-1" />
                <div className="px-3.5 pt-1 pb-1 text-[10px] font-bold uppercase tracking-wider text-fg-muted">{hub.short}</div>
                <Link
                  href={`/tours/${slug}`}
                  className={`flex items-center justify-between px-3.5 py-3 rounded-lg transition-colors ${
                    isHub ? 'bg-sky-500/[0.10]' : 'hover:bg-white/[0.04]'
                  }`}
                  onClick={() => setIsOpen(false)}
                >
                  <div className="flex items-center gap-2">
                    <span className={`w-1.5 h-1.5 rounded-full ${isHub ? 'bg-sky-400 shadow-[0_0_6px_rgba(56,189,248,0.5)]' : 'bg-sky-500/60'}`} />
                    <div>
                      <div className={`text-sm font-semibold ${isHub ? 'text-sky-200' : 'text-white'}`}>{hub.short} Theater</div>
                      <div className="text-[11px] text-fg-muted">{hubStats ? `${hubStats.openShows} playing now · ${hub.menuSub}` : hub.menuSub}</div>
                    </div>
                  </div>
                  {isHub && (
                    <svg className="w-4 h-4 text-sky-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                  )}
                </Link>
              </Fragment>
            );
          })}
          {featureFlags.regional && ((stats.auRegional?.shows ?? 0) > 0 || isAustralia) && (
            <>
            <div className="h-px bg-white/[0.06] mx-2 my-1" />
            <div className="px-3.5 pt-1 pb-1 text-[10px] font-bold uppercase tracking-wider text-fg-muted">Australia</div>
            <Link
              href="/browse/australian-theatre"
              className={`flex items-center justify-between px-3.5 py-3 rounded-lg transition-colors ${
                isAustralia ? 'bg-teal-500/[0.10]' : 'hover:bg-white/[0.04]'
              }`}
              onClick={() => setIsOpen(false)}
            >
              <div className="flex items-center gap-2">
                <span className={`w-1.5 h-1.5 rounded-full ${isAustralia ? 'bg-teal-400 shadow-[0_0_6px_rgba(45,212,191,0.5)]' : 'bg-teal-500/60'}`} />
                <div>
                  <div className={`text-sm font-semibold ${isAustralia ? 'text-teal-200' : 'text-white'}`}>Australian Theatre</div>
                  <div className="text-[11px] text-fg-muted">Pilot · {stats.auRegional?.shows ?? 0} scored {stats.auRegional?.shows === 1 ? 'show' : 'shows'}</div>
                </div>
              </div>
              {isAustralia && (
                <svg className="w-4 h-4 text-teal-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                </svg>
              )}
            </Link>
            </>
          )}
        </div>
      )}
    </div>
  );
}
