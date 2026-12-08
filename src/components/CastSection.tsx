'use client';

import { useState } from 'react';
import Link from 'next/link';
import type { CastMemberOBC } from '@/lib/data-types';
import type { ShowTonyInfo } from '@/lib/data-tony-noms';
import { TrophyIcon } from '@/components/icons';
import { isLondonMarket } from '@/lib/market-utils';
import { principalsFirst } from '@/lib/cast-order';
import { isPreOpeningStatus } from '@/lib/pre-opening';
import { ShowMoreButton } from '@/components/show-cards';

function abbreviateTonyCategory(categories: string[]): string {
  // Prefer acting categories in cast context (more relevant than "Book" or "Score")
  const actingCats = categories.filter(c =>
    c.includes('Actor') || c.includes('Actress')
  );
  const cat = (actingCats.length > 0 ? actingCats[0] : categories[0]) || '';
  let s = cat.replace('Best ', '');
  if (s.includes(' in a Musical')) return s.replace(' in a Musical', '') + ' (Musical)';
  if (s.includes(' in a Play')) return s.replace(' in a Play', '') + ' (Play)';
  if (s.includes(' of a Musical')) return s.replace(' of a Musical', '') + ' (Musical)';
  if (s.includes(' of a Play')) return s.replace(' of a Play', '') + ' (Play)';
  return s;
}

interface CastSectionProps {
  openingNightCast: CastMemberOBC[];
  currentCast?: CastMemberOBC[] | null;
  currentCastUpdatedAt?: string | null;
  replacements?: CastMemberOBC[] | null;
  showStatus: string;
  openingDate?: string | null;
  category?: string;
  actorSlugs?: Record<string, string>;  // ibdbPersonId → slug
  tonyMap?: Record<string, ShowTonyInfo>;  // ibdbPersonId → Tony info for this show
}

const STALE_OPENING_THRESHOLD_MS = 2 * 365 * 24 * 60 * 60 * 1000;

// Phones showed every cast row on 2-3 lines, eight rows per list, three lists
// (owner, 2026-12-07: "the cast lists are still giant"). Rows are now one line
// each and lists fold earlier: the first list shows six, later lists four.
const INITIAL_COUNT = 6;
const SECONDARY_COUNT = 4;

function formatDate(dateStr: string): string {
  try {
    const date = new Date(dateStr);
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return dateStr;
  }
}

function CastList({ cast, initialCount = INITIAL_COUNT, actorSlugs, tonyMap }: { cast: CastMemberOBC[]; initialCount?: number; actorSlugs?: Record<string, string>; tonyMap?: Record<string, ShowTonyInfo> }) {
  const [expanded, setExpanded] = useState(false);
  // Named roles before ensemble/swings/understudies, so the first eight rows
  // are the leads (BRO-7426).
  const ordered = principalsFirst(cast);
  const visible = expanded ? ordered : ordered.slice(0, initialCount);
  const hasMore = cast.length > initialCount;

  return (
    <>
      <ul className="space-y-1.5" data-testid="cast-list">
        {visible.map((member, i) => {
          const slug = member.ibdbPersonId && actorSlugs?.[member.ibdbPersonId];
          const tonyInfo = member.ibdbPersonId && tonyMap?.[member.ibdbPersonId];
          return (
            <li key={i} className="text-sm leading-snug">
              {/* Line 1: name, then the role cut to fit, so a row never wraps. */}
              <div className="flex items-baseline min-w-0">
              {slug ? (
                <Link href={`/cast/${slug}`} className="shrink-0 text-white font-medium hover:text-brand transition-colors">
                  {member.name}
                </Link>
              ) : (
                // Non-linked cast: West End / Off-Broadway performers without
                // IBDB entries (most are UK / Irish actors with no Broadway
                // history). Subtle italic + dotted underline signals "name is
                // real, just not in our actor-profile database". Tooltip
                // explains why. See memory/feedback_orphan_cast_invisible_by_design.md
                <span
                  className="shrink-0 text-gray-200 font-medium italic decoration-dotted decoration-gray-600 underline underline-offset-4"
                  title="Actor profile not yet available"
                >
                  {member.name}
                </span>
              )}
              <span className="min-w-0 truncate text-fg-muted text-[13px] sm:text-sm before:content-['·'] before:mx-1.5 sm:before:mx-2 before:text-fg-muted" title={member.role}>
                {member.role}
              </span>
              </div>
              {/* Line 2, only when there is something to say: Tony and debut tags. */}
              {(tonyInfo || (member.flags && member.flags.length > 0)) && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5">
              {tonyInfo && (
                <span className={`self-start inline-flex items-center gap-0.5 text-[10px] font-medium px-1.5 py-0.5 rounded border ${
                  tonyInfo.won
                    ? 'bg-yellow-500/20 text-yellow-300 border-yellow-500/30'
                    : 'bg-sky-500/15 text-sky-400 border-sky-500/25'
                }`} title={tonyInfo.categories.join(', ')}>
                  <TrophyIcon className="w-2.5 h-2.5" />
                  {tonyInfo.won ? 'Winner' : 'Nom'}: {abbreviateTonyCategory(tonyInfo.categories)}
                </span>
              )}
              {member.flags && member.flags.length > 0 && (
                <span className="text-xs text-amber-500/70">
                  {member.flags.join(', ')}
                </span>
              )}
              </div>
              )}
            </li>
          );
        })}
      </ul>
      {hasMore && (
        <ShowMoreButton
          expanded={expanded}
          onToggle={() => setExpanded(!expanded)}
          moreLabel={`Show all ${cast.length}`}
          className="mt-3"
          testId="cast-show-more"
        />
      )}
    </>
  );
}

export default function CastSection({ openingNightCast, currentCast, currentCastUpdatedAt, replacements, showStatus, openingDate, category, actorSlugs, tonyMap }: CastSectionProps) {
  const hasOBC = openingNightCast.length > 0;
  const hasCurrentCast = currentCast && currentCast.length > 0;
  const hasReplacements = replacements && replacements.length > 0;
  const isOpen = showStatus === 'open' || showStatus === 'previews' || showStatus === 'upcoming';
  // Before opening night the current cast IS the opening cast: one list,
  // headed "Cast", instead of the same names twice (BRO-7426).
  const singleList = isOpen && isPreOpeningStatus(showStatus) && !!hasCurrentCast && hasOBC;

  // OBC for an actively-running show that opened >2y ago is almost certainly
  // not the cast on stage tonight. We don't have currentCast for it (IBDB only
  // tracks Broadway), so warn rather than silently displaying stale names.
  const obcLikelyStale = !!(
    isOpen &&
    !hasCurrentCast &&
    hasOBC &&
    openingDate &&
    Date.now() - new Date(openingDate).getTime() > STALE_OPENING_THRESHOLD_MS
  );

  // Unified eyebrow style used for every sub-heading in this content card,
  // matching the show-card chrome family (audience/critic/awards/etc.).
  const eyebrow = "text-[11px] font-bold uppercase tracking-[0.12em] text-gray-400 leading-none m-0";

  // Empty state: open show, no cast data anywhere. Most OB/WE shows fall here
  // because IBDB only indexes Broadway. Show an honest placeholder rather
  // than hiding the section, so users know cast info wasn't quietly omitted.
  if (!hasOBC && !hasCurrentCast && !hasReplacements) {
    if (!isOpen) return null;
    return (
      <div className="mb-8">
        <section className="card p-5 sm:p-6">
          <h2 className={`${eyebrow} mb-3`}>Cast</h2>
          <p className="text-sm text-gray-400 leading-snug">
            Cast information is not yet available for this production.
          </p>
        </section>
      </div>
    );
  }

  return (
    <div className="mb-8">
      <section className="card p-5 sm:p-6">
        {/* Current Cast — shown first for open shows */}
        {isOpen && hasCurrentCast && (
          <>
            <header className="flex items-center justify-between gap-3 mb-4">
              <h2 className={eyebrow}>{singleList ? 'Cast' : 'Current Cast'}</h2>
              {currentCastUpdatedAt && (
                <span className="text-[11px] font-medium tracking-[0.06em] text-fg-muted lowercase shrink-0">
                  updated {formatDate(currentCastUpdatedAt)}
                </span>
              )}
            </header>
            <CastList cast={currentCast!} actorSlugs={actorSlugs} tonyMap={tonyMap} />
            {hasOBC && !singleList && <div className="border-t border-white/10 my-5" />}
          </>
        )}

        {/* Opening Night Cast */}
        {hasOBC && !singleList && (
          <>
            <h2 className={`${eyebrow} mb-4`}>
              {category === 'broadway' || !category ? 'Original Broadway Cast' : isLondonMarket(category) ? 'Original London Cast' : 'Original Cast'}
            </h2>
            {obcLikelyStale && (
              <p className="text-xs text-amber-500/80 mb-3 leading-snug">
                Current cast unavailable. The list below is the original cast, and performers on stage today may differ.
              </p>
            )}
            <CastList cast={openingNightCast} initialCount={isOpen && hasCurrentCast ? SECONDARY_COUNT : INITIAL_COUNT} actorSlugs={actorSlugs} tonyMap={tonyMap} />
          </>
        )}

        {/* Replacements */}
        {hasReplacements && (
          <>
            {hasOBC && <div className="border-t border-white/10 my-5" />}
            <h2 className={`${eyebrow} mb-4`}>
              Notable Replacements
            </h2>
            <CastList cast={replacements!} initialCount={SECONDARY_COUNT} actorSlugs={actorSlugs} tonyMap={tonyMap} />
          </>
        )}
      </section>
    </div>
  );
}
