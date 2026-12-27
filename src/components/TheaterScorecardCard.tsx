'use client';

import { useId, useState, type JSX } from 'react';
import Link from 'next/link';
import { ShowMoreButton } from '@/components/show-cards';
import type { TheaterVenueScores, TheaterAccessibility, TheaterExternalLinks } from '@/lib/data-types';
import { featureFlags } from '@/config/feature-flags';
import AccessibilityBadges from './AccessibilityBadges';
import SeatViewLinks from './SeatViewLinks';

interface TheaterScorecardCardProps {
  venueScores: TheaterVenueScores;
  accessibility?: TheaterAccessibility;
  externalLinks?: TheaterExternalLinks;
  theaterName: string;
  theaterSlug: string;
  defaultExpanded?: boolean;
}

const DIMENSIONS: { key: keyof Pick<TheaterVenueScores, 'sightlines' | 'sound' | 'comfort' | 'ambiance' | 'facilities'>; label: string; icon: JSX.Element }[] = [
  { key: 'sightlines', label: 'Sightlines', icon: <EyeIcon /> },
  { key: 'sound', label: 'Sound', icon: <SoundIcon /> },
  { key: 'comfort', label: 'Comfort', icon: <ComfortIcon /> },
  { key: 'ambiance', label: 'Ambiance', icon: <SparkleIcon /> },
  { key: 'facilities', label: 'Restrooms', icon: <FacilitiesIcon /> },
];

function getScoreColor(score: number): string {
  if (score >= 4) return 'bg-score-great';
  if (score >= 3) return 'bg-score-tepid';
  return 'bg-score-skip';
}

function getScoreTextColor(score: number): string {
  if (score >= 4) return 'text-score-great';
  if (score >= 3) return 'text-score-tepid';
  return 'text-score-skip';
}

function getScoreLabel(score: number): string {
  if (score >= 5) return 'Outstanding';
  if (score >= 4) return 'Good';
  if (score >= 3) return 'Passable';
  if (score >= 2) return 'Poor';
  return 'Bad';
}

function getVenueDesignation(overall: number): { label: string; color: string; chip: string } {
  if (overall >= 4.5) return { label: 'Exceptional Venue', color: 'text-score-great', chip: 'bg-score-great-bg text-score-great border border-score-great/30' };
  if (overall >= 3.8) return { label: 'Great Venue', color: 'text-score-great', chip: 'bg-score-great-bg text-score-great border border-score-great/30' };
  if (overall >= 3.0) return { label: 'Typical Venue', color: 'text-score-tepid', chip: 'bg-score-tepid-bg text-score-tepid border border-score-tepid/30' };
  if (overall >= 2.5) return { label: 'Below Average', color: 'text-score-skip', chip: 'bg-score-skip-bg text-score-skip border border-score-skip/30' };
  return { label: 'Rough Venue', color: 'text-score-skip', chip: 'bg-score-skip-bg text-score-skip border border-score-skip/30' };
}

// Icons
function EyeIcon() {
  return (
    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
    </svg>
  );
}

function SoundIcon() {
  return (
    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.536 8.464a5 5 0 010 7.072M12 6.253v11.494m-3.536-1.322a5 5 0 010-7.072M6.343 6.343A8 8 0 1017.657 17.657" />
    </svg>
  );
}

function ComfortIcon() {
  return (
    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 19h16M5 7a2 2 0 012-2h10a2 2 0 012 2v8a2 2 0 01-2 2H7a2 2 0 01-2-2V7zm2 0v8h10V7H7z" />
    </svg>
  );
}

function SparkleIcon() {
  return (
    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z" />
    </svg>
  );
}

function FacilitiesIcon() {
  return (
    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" />
    </svg>
  );
}

function ScoreDots({ score, label, icon }: { score: number; label: string; icon: JSX.Element }) {
  return (
    <div className="flex items-center gap-2" role="meter" aria-valuenow={score} aria-valuemin={1} aria-valuemax={5} aria-label={`${label}: ${score} out of 5`}>
      <div className="flex items-center gap-1.5 w-24 sm:w-28 flex-shrink-0">
        <span className={getScoreTextColor(score)}>{icon}</span>
        <span className="text-xs text-gray-400">{label}</span>
      </div>
      <div className="flex gap-1">
        {[1, 2, 3, 4, 5].map(i => (
          <div
            key={i}
            className={`w-5 h-5 sm:w-[22px] sm:h-[22px] rounded ${i <= score ? getScoreColor(score) : 'bg-white/[0.06]'}`}
          />
        ))}
      </div>
      <span className={`text-xs font-medium text-fg-muted ml-1`}>{score}/5</span>
    </div>
  );
}

export default function TheaterScorecardCard({
  venueScores,
  accessibility,
  externalLinks,
  theaterName,
  theaterSlug,
  defaultExpanded = false,
}: TheaterScorecardCardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const detailsId = useId();

  // Feature flag check must live here (client component) — not in the SSR parent
  if (!featureFlags.theaterScorecard) return null;

  // Don't render if no scores
  if (!venueScores.sightlines && !venueScores.sound && !venueScores.comfort && !venueScores.ambiance && !venueScores.facilities) {
    return null;
  }

  const overall = venueScores.overall;
  const designation = overall != null ? getVenueDesignation(overall) : null;

  return (
    <section className="card p-5 sm:p-6 pb-4 sm:pb-5 mb-5 sm:mb-8" aria-labelledby="theater-scorecard-heading">
      {/* Unified scorecard chrome: eyebrow + designation pill in meta slot */}
      <header className="flex items-center justify-between gap-3 mb-4">
        <h2 id="theater-scorecard-heading" className="text-[11px] font-bold uppercase tracking-[0.12em] text-gray-400 leading-none m-0">Theater Scorecard</h2>
        {designation && (
          <span className={`inline-flex items-center px-2 py-0.5 rounded-pill text-[10px] font-bold uppercase tracking-[0.1em] shrink-0 ${designation.chip}`}>
            {designation.label}
          </span>
        )}
      </header>

      {/* Hero lockup: venue name as the hero title */}
      <div className="mb-3">
        <Link
          href={`/theater/${theaterSlug}`}
          className="tap-compact inline-block text-white font-extrabold text-xl sm:text-[1.375rem] leading-[1.15] hover:text-brand transition-colors"
        >
          {theaterName}
        </Link>
      </div>

      {/* Summary: three lines until the reader asks for more (owner, 2026-12-07) */}
      {venueScores.summary && (
        <p className={`text-sm text-gray-300 leading-relaxed mb-3 ${expanded ? '' : 'line-clamp-3 break-words'}`} data-testid="theater-summary">{venueScores.summary}</p>
      )}

      <div id={detailsId} hidden={!expanded}>
        <>
          {/* Score pips */}
          <div className="space-y-2.5 mt-4 mb-4">
            {DIMENSIONS.map(({ key, label, icon }) => {
              const score = venueScores[key];
              if (score == null) return null;
              return <ScoreDots key={key} score={score} label={label} icon={icon} />;
            })}
          </div>

          {/* Accessibility badges */}
          <AccessibilityBadges accessibility={accessibility} />

          {/* External links */}
          <SeatViewLinks externalLinks={externalLinks} />

          {/* Methodology note */}
          <p className="text-[9px] text-fg-muted mt-3 leading-relaxed">
            Venue ratings based on audience reviews from SeatPlan, A View From My Seat, and community feedback.
          </p>
        </>
      </div>

      <ShowMoreButton
        expanded={expanded}
        controlsId={detailsId}
        onToggle={() => setExpanded((v) => !v)}
        moreLabel="Show more"
        className="mt-1 mb-3"
        testId="theater-scorecard-toggle"
      />

      {/* Footer link to the cross-show theater leaderboard */}
      <div className="mt-3 sm:mt-1.5 sm:-mb-2">
        <Link
          href="/theater"
          className="tap-compact inline-flex items-center gap-1.5 text-xs font-medium text-brand hover:text-brand-hover transition-colors group"
        >
          <span>Explore all theaters</span>
          <span className="inline-block transition-transform group-hover:translate-x-0.5" aria-hidden="true">→</span>
        </Link>
      </div>
    </section>
  );
}
