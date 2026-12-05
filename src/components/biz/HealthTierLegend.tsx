/**
 * HealthTierLegend (BRO-825): the cutoffs behind the "Now:" tier in the /biz
 * running-shows table, printed from HEALTH_TIER_CUTOFFS so the words can never
 * drift from the rule. /biz only (owner, 2026-12-05).
 */
import { HEALTH_TIER_CUTOFFS, type HealthTier } from '@/lib/commercial-metrics';

/** Tier text colors from the status tokens (CLAUDE.md §4): good green, middle neutral, warning, danger. */
export const HEALTH_TIER_TEXT_CLASS: Record<HealthTier, string> = {
  Blockbuster: 'text-status-open',
  Healthy: 'text-status-open',
  Holding: 'text-gray-300',
  Struggling: 'text-score-tepid',
  Critical: 'text-score-skip',
};

function cutoffText(i: number): string {
  const { minRatio } = HEALTH_TIER_CUTOFFS[i];
  if (i === HEALTH_TIER_CUTOFFS.length - 1) return `under ${HEALTH_TIER_CUTOFFS[i - 1].minRatio}x`;
  if (i === 0) return `${minRatio}x or more`;
  return `${minRatio}x to ${HEALTH_TIER_CUTOFFS[i - 1].minRatio}x`;
}

export default function HealthTierLegend() {
  return (
    <div className="text-sm text-gray-400 mb-4" data-testid="biz-health-tier-legend">
      <p className="mb-2">
        <span className="text-gray-300 font-semibold">Now</span> is how a show is doing this month, next to its
        designation for the whole run. It is the last 4 weeks&apos; average gross divided by the show&apos;s weekly
        break-even. Shows missing either figure get no label.
      </p>
      <ul role="list" className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {HEALTH_TIER_CUTOFFS.map((c, i) => (
          <li key={c.tier}>
            <span className={`font-semibold ${HEALTH_TIER_TEXT_CLASS[c.tier]}`}>{c.tier}</span>{' '}
            <span className="tabular-nums">{cutoffText(i)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
