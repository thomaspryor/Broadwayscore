'use client';

import { useState, useEffect, useCallback } from 'react';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { getScoreColorClass, getScoreTier } from '@/components/show-cards';
import { getGoldThreshold } from '@/config/score-buckets';

interface StickyScoreHeaderProps {
  title: string;
  score?: number | null;
  showAfterPx?: number;
  category?: string;
  backHref?: string;
  /** Ticket button for the right side of the bar. Its own component decides whether anything is on sale. */
  ticketCta?: ReactNode;
}

export default function StickyScoreHeader({ title, score, showAfterPx = 200, category, backHref = '/', ticketCta }: StickyScoreHeaderProps) {
  const [isVisible, setIsVisible] = useState(false);

  // Throttled scroll handler for better performance
  const handleScroll = useCallback(() => {
    setIsVisible(window.scrollY > showAfterPx);
  }, [showAfterPx]);

  useEffect(() => {
    let ticking = false;
    const throttledScroll = () => {
      if (!ticking) {
        window.requestAnimationFrame(() => {
          handleScroll();
          ticking = false;
        });
        ticking = true;
      }
    };

    window.addEventListener('scroll', throttledScroll, { passive: true });
    return () => window.removeEventListener('scroll', throttledScroll);
  }, [handleScroll]);

  if (!isVisible) return null;

  const roundedScore = score ? Math.round(score) : null;
  const scoreColorClass = roundedScore !== null ? getScoreColorClass(roundedScore, category) : 'bg-gray-600';
  const tier = roundedScore !== null ? getScoreTier(roundedScore, category) : null;
  const scoreLabel = tier?.label ?? '';
  // Dark text on bright backgrounds (gold, amber), white on everything else
  const goldThreshold = getGoldThreshold(category);
  const scoreTextClass = (roundedScore !== null && (roundedScore >= goldThreshold || (roundedScore >= 55 && roundedScore < 65))) ? 'text-gray-900' : 'text-white';

  return (
    <div
      className="left-0 right-0 z-[59] bg-surface border-b border-white/10 transition-transform duration-200"
      role="banner"
      aria-label={`${title} - Score: ${roundedScore ?? 'Not rated'}`}
      style={{
        position: 'fixed',
        top: '64px',
      }}
    >
      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-2 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            href={backHref}
            className="text-gray-400 hover:text-white transition-colors flex-shrink-0 inline-flex items-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface rounded"
            aria-label="Back to all shows"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
          </Link>
          {roundedScore !== null && (
            <div
              className={`w-8 h-8 ${scoreColorClass} rounded-lg flex items-center justify-center flex-shrink-0`}
              role="meter"
              aria-valuenow={roundedScore}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={`CriticScore: ${roundedScore} - ${scoreLabel}`}
            >
              <span className={`text-sm font-bold ${scoreTextClass}`} aria-hidden="true">{roundedScore}</span>
            </div>
          )}
          <h2 className="text-sm font-semibold text-white truncate">{title}</h2>
        </div>
        {ticketCta}
      </div>
    </div>
  );
}
