'use client';

import { Fragment, useState, useMemo } from 'react';
import Link from 'next/link';
import { ScoreBadge } from '@/components/show-cards';
import { ensureHttps } from '@/lib/url-utils';
import { affiliateLink, affiliateRel, trackTicketClick } from '@/lib/affiliate-utils';
import { formatTicketPrice } from '@/lib/formatting';

type SortDirection = 'asc' | 'desc';
type SortColumn = 'show' | 'lottery' | 'rush' | 'sro' | 'score';
type TicketMarket = 'broadway' | 'west-end';

export interface DiscountShowRow {
  id: string;
  slug: string;
  title: string;
  score: number | null;
  lottery: {
    price: number;
    label: string;
    platform: string | null;
    url: string | null;
    time: string | null;
    instructions: string | null;
  } | null;
  rush: {
    price: number;
    label: string;
    platform: string | null;
    url: string | null;
    time: string | null;
    location: string | null;
    instructions: string | null;
  } | null;
  sro: {
    price: number;
    time: string | null;
    instructions: string | null;
  } | null;
}

function SortIcon({ direction, active }: { direction: SortDirection; active: boolean }) {
  if (!active) {
    return (
      <span className="ml-1 text-fg-muted opacity-0 group-hover:opacity-100 transition-opacity">
        ↕
      </span>
    );
  }
  return (
    <span className="ml-1 text-brand">
      {direction === 'asc' ? '↑' : '↓'}
    </span>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      className={`w-4 h-4 text-fg-muted transition-transform ${open ? 'rotate-180' : ''}`}
      fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"
    >
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
    </svg>
  );
}

function ExternalLinkIcon() {
  return (
    <svg className="w-3 h-3 inline-block ml-0.5 -mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
    </svg>
  );
}

// A price with a link opens the booking page; one without (SRO is always box
// office only) is plain text that lets the click reach the row, which opens
// the detail panel with the time and instructions. The cells used to swallow
// every click, so an unlinked chip did nothing (BRO-3674 rage clicks on $40).
function PriceCell({ price, url, platform, color, bgColor, market, showId, showName, showStatus }: { price: number; url?: string; platform?: string; color: string; bgColor: string; market: TicketMarket; showId: string; showName: string; showStatus?: string }) {
  const badge = (
    <span className={`inline-flex items-center gap-0.5 px-1.5 sm:px-2 py-0.5 sm:py-1 rounded-md sm:rounded-lg border text-xs sm:text-sm font-semibold ${bgColor} ${color}`}>
      {formatTicketPrice(price, market)}
      {url && <ExternalLinkIcon />}
    </span>
  );

  if (url) {
    const { url: href, isAffiliate, marker } = affiliateLink(ensureHttps(url)!, platform || '', 'discount-tickets');
    return (
      <a
        href={href}
        target="_blank"
        rel={affiliateRel(isAffiliate)}
        data-affiliate-platform={marker}
        className="hover:brightness-125 transition-all"
        onClick={(e) => { e.stopPropagation(); trackTicketClick({ showId, showName, platform: platform || '', pageType: 'discount-tickets', showStatus, isAffiliate }); }}
      >
        {badge}
      </a>
    );
  }
  return badge;
}

function ClockIcon() {
  return (
    <svg className="w-3.5 h-3.5 shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
    </svg>
  );
}

function ActionLinkIcon() {
  return (
    <svg className="w-3.5 h-3.5 inline-block" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
    </svg>
  );
}

function DetailPanel({ row, market }: { row: DiscountShowRow; market: TicketMarket }) {
  const hasSections = row.lottery || row.rush || row.sro;
  if (!hasSections) return null;

  return (
    <tr className="bg-white/[0.02] border-b border-white/5">
      <td colSpan={6} className="px-4 py-2">
        <div className="flex flex-col sm:flex-row gap-2">
          {row.lottery && (
            <div className="flex-1 bg-purple-500/10 border border-purple-500/20 rounded-lg p-3">
              <div className="flex items-start justify-between gap-2 mb-2">
                <span className="font-semibold text-purple-300 text-sm">{row.lottery.label}</span>
                <span className="font-bold text-white text-lg">{formatTicketPrice(row.lottery.price, market)}</span>
              </div>
              {row.lottery.time && (
                <div className="flex items-start gap-1.5 text-gray-400 text-xs mb-1">
                  <ClockIcon />
                  <span>{row.lottery.time}</span>
                </div>
              )}
              {row.lottery.instructions && (
                <p className="text-gray-400 text-xs leading-relaxed">{row.lottery.instructions}</p>
              )}
              {row.lottery.url && (() => {
                const { url, isAffiliate, marker } = affiliateLink(ensureHttps(row.lottery.url)!, row.lottery.platform || '', 'lottery');
                return (
                  <a
                    href={url}
                    target="_blank"
                    rel={affiliateRel(isAffiliate)}
                    data-affiliate-platform={marker}
                    className="inline-flex items-center gap-1.5 text-purple-400 hover:text-purple-300 font-medium text-xs mt-2 transition-colors"
                    onClick={(e) => { e.stopPropagation(); trackTicketClick({ showId: row.id, showName: row.title, platform: row.lottery!.platform || '', pageType: 'lottery', isAffiliate }); }}
                  >
                    Enter on {row.lottery.platform || 'website'}
                    <ActionLinkIcon />
                  </a>
                );
              })()}
            </div>
          )}

          {row.rush && (
            <div className="flex-1 bg-emerald-500/10 border border-emerald-500/20 rounded-lg p-3">
              <div className="flex items-start justify-between gap-2 mb-2">
                <span className="font-semibold text-emerald-300 text-sm">{row.rush.label}</span>
                <span className="font-bold text-white text-lg">{formatTicketPrice(row.rush.price, market)}</span>
              </div>
              {row.rush.time && (
                <div className="flex items-start gap-1.5 text-gray-400 text-xs mb-1">
                  <ClockIcon />
                  <span>{row.rush.time}</span>
                </div>
              )}
              {row.rush.location && (
                <p className="text-gray-400 text-xs">{row.rush.location}</p>
              )}
              {row.rush.instructions && (
                <p className="text-gray-400 text-xs leading-relaxed">{row.rush.instructions}</p>
              )}
              {row.rush.url && (() => {
                const { url, isAffiliate, marker } = affiliateLink(ensureHttps(row.rush.url)!, row.rush.platform || '', 'rush');
                return (
                  <a
                    href={url}
                    target="_blank"
                    rel={affiliateRel(isAffiliate)}
                    data-affiliate-platform={marker}
                    className="inline-flex items-center gap-1.5 text-emerald-400 hover:text-emerald-300 font-medium text-xs mt-2 transition-colors"
                    onClick={(e) => { e.stopPropagation(); trackTicketClick({ showId: row.id, showName: row.title, platform: row.rush!.platform || '', pageType: 'rush', isAffiliate }); }}
                  >
                    Get on {row.rush.platform || 'website'}
                    <ActionLinkIcon />
                  </a>
                );
              })()}
            </div>
          )}

          {row.sro && (
            <div className="flex-1 bg-gray-500/10 border border-white/10 rounded-lg p-3">
              <div className="flex items-start justify-between gap-2 mb-2">
                <span className="font-semibold text-gray-300 text-sm">Standing Room</span>
                <span className="font-bold text-white text-lg">{formatTicketPrice(row.sro.price, market)}</span>
              </div>
              {row.sro.time && (
                <div className="flex items-start gap-1.5 text-gray-400 text-xs mb-1">
                  <ClockIcon />
                  <span>{row.sro.time}</span>
                </div>
              )}
              {row.sro.instructions && (
                <p className="text-gray-400 text-xs leading-relaxed">{row.sro.instructions}</p>
              )}
            </div>
          )}
        </div>
      </td>
    </tr>
  );
}

interface DiscountTicketsTableProps {
  rows: DiscountShowRow[];
  market?: TicketMarket;
}

export function DiscountTicketsTable({ rows, market = 'broadway' }: DiscountTicketsTableProps) {
  const [sortColumn, setSortColumn] = useState<SortColumn>('score');
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc');
  const [expandedSlug, setExpandedSlug] = useState<string | null>(null);

  const handleSort = (column: SortColumn) => {
    if (sortColumn === column) {
      setSortDirection(d => d === 'asc' ? 'desc' : 'asc');
    } else {
      setSortColumn(column);
      setSortDirection(column === 'score' ? 'desc' : 'asc');
    }
  };

  const sortedRows = useMemo(() => {
    return [...rows].sort((a, b) => {
      let aVal: number | string | null = null;
      let bVal: number | string | null = null;

      switch (sortColumn) {
        case 'show':
          aVal = a.title.toLowerCase();
          bVal = b.title.toLowerCase();
          break;
        case 'lottery':
          aVal = a.lottery?.price ?? null;
          bVal = b.lottery?.price ?? null;
          break;
        case 'rush':
          aVal = a.rush?.price ?? null;
          bVal = b.rush?.price ?? null;
          break;
        case 'sro':
          aVal = a.sro?.price ?? null;
          bVal = b.sro?.price ?? null;
          break;
        case 'score':
          aVal = a.score;
          bVal = b.score;
          break;
      }

      if (aVal === null && bVal === null) return 0;
      if (aVal === null) return 1;
      if (bVal === null) return -1;

      if (typeof aVal === 'string' && typeof bVal === 'string') {
        return sortDirection === 'asc' ? aVal.localeCompare(bVal) : bVal.localeCompare(aVal);
      }

      const numA = aVal as number;
      const numB = bVal as number;
      return sortDirection === 'asc' ? numA - numB : numB - numA;
    });
  }, [rows, sortColumn, sortDirection]);

  const headerClass = "py-3 px-1.5 sm:px-3 text-gray-400 font-medium cursor-pointer hover:text-white transition-colors select-none group text-sm";

  return (
    <div className="card overflow-clip">
      <div className="table-sticky-page">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-white/10 bg-surface-overlay">
              <th className="text-left py-3 px-2 sm:px-3 text-gray-400 font-medium text-sm w-6 sm:w-8 hidden sm:table-cell">#</th>
              <th className={`text-left ${headerClass}`} onClick={() => handleSort('show')}>
                Show
                <SortIcon direction={sortDirection} active={sortColumn === 'show'} />
              </th>
              <th className={`text-center ${headerClass}`} onClick={() => handleSort('lottery')}>
                Lottery
                <SortIcon direction={sortDirection} active={sortColumn === 'lottery'} />
              </th>
              <th className={`text-center ${headerClass}`} onClick={() => handleSort('rush')}>
                Rush
                <SortIcon direction={sortDirection} active={sortColumn === 'rush'} />
              </th>
              <th className={`text-center ${headerClass}`} onClick={() => handleSort('sro')}>
                SRO
                <SortIcon direction={sortDirection} active={sortColumn === 'sro'} />
              </th>
              <th className={`text-center hidden md:table-cell ${headerClass}`} onClick={() => handleSort('score')}>
                Score
                <SortIcon direction={sortDirection} active={sortColumn === 'score'} />
              </th>
            </tr>
          </thead>
          <tbody>
            {sortedRows.map((row, index) => {
              const isExpanded = expandedSlug === row.slug;
              const hasDetails = row.lottery || row.rush || row.sro;

              return (
                <Fragment key={row.slug}>
                  <tr
                    className={`border-b border-white/5 transition-colors ${hasDetails ? 'cursor-pointer hover:bg-white/5' : ''} ${isExpanded ? 'border-b-0' : ''}`}
                    onClick={() => hasDetails && setExpandedSlug(isExpanded ? null : row.slug)}
                    onKeyDown={(e) => {
                      if (!hasDetails || e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setExpandedSlug(isExpanded ? null : row.slug);
                      }
                    }}
                    tabIndex={hasDetails ? 0 : undefined}
                    aria-expanded={hasDetails ? isExpanded : undefined}
                  >
                    <td className="py-3 px-2 sm:px-3 w-6 sm:w-8 hidden sm:table-cell">
                      <span className="text-fg-muted text-xs font-bold">
                        {index + 1}
                      </span>
                    </td>
                    <td className="py-3 px-2 sm:px-3 max-w-0 w-full lg:w-auto lg:max-w-none">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <Link
                          href={`/show/${row.slug}`}
                          className="text-white hover:text-brand transition-colors font-medium text-sm sm:text-base max-sm:leading-[44px] truncate min-w-0 flex-1"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {row.title}
                        </Link>
                        {hasDetails && (
                          <span className="shrink-0 ml-auto pl-1">
                            <ChevronIcon open={isExpanded} />
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-1.5 sm:px-3 text-center whitespace-nowrap">
                      {row.lottery ? (
                        <PriceCell
                          price={row.lottery.price}
                          url={row.lottery.url || undefined}
                          platform={row.lottery.platform || undefined}
                          color="text-purple-300"
                          bgColor="bg-purple-500/15 border-purple-500/30"
                          market={market}
                          showId={row.id}
                          showName={row.title}
                        />
                      ) : (
                        <span className="text-fg-muted">–</span>
                      )}
                    </td>
                    <td className="py-3 px-1.5 sm:px-3 text-center whitespace-nowrap">
                      {row.rush ? (
                        <PriceCell
                          price={row.rush.price}
                          url={row.rush.url || undefined}
                          platform={row.rush.platform || undefined}
                          color="text-emerald-300"
                          bgColor="bg-emerald-500/15 border-emerald-500/30"
                          market={market}
                          showId={row.id}
                          showName={row.title}
                        />
                      ) : (
                        <span className="text-fg-muted">–</span>
                      )}
                    </td>
                    <td className="py-3 px-1.5 sm:px-3 text-center whitespace-nowrap">
                      {row.sro ? (
                        <PriceCell
                          price={row.sro.price}
                          url={undefined}
                          color="text-gray-300"
                          bgColor="bg-gray-500/15 border-white/15"
                          market={market}
                          showId={row.id}
                          showName={row.title}
                        />
                      ) : (
                        <span className="text-fg-muted">–</span>
                      )}
                    </td>
                    <td className="py-3 px-2 sm:px-3 text-center hidden md:table-cell">
                      <ScoreBadge score={row.score} size="sm" showCrown />
                    </td>
                  </tr>
                  {isExpanded && <DetailPanel row={row} market={market} />}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
