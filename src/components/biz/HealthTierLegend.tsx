/**
 * HealthTierLegend (BRO-825): the cutoffs behind the "Now:" tier in the /biz
 * running-shows table, printed from HEALTH_TIER_CUTOFFS so the words can never
 * drift from the rule. /biz only (owner, 2026-12-05).
 */
import { HEALTH_TIER_CUTOFFS, type HealthTier } from '@/lib/commercial-metrics';

/** Tier text colors from the status tokens (CLAUDE.md §4): good green, middle neutral, warning, danger. */
export const HEALTH_TIER_TEXT_CLASS: Record<HealthTier, string> = {
  'Raking it in': 'text-status-open',
  'Making money': 'text-status-open',
  'Close to break-even': 'text-gray-300',
  'Below break-even': 'text-score-tepid',
  'Bleeding money': 'text-score-skip',
  // Section names, in the colors of their /biz badges.
  'Closing Watch': 'text-score-tepid',
  'Closing Before Recouping': 'text-score-skip',
  'At Risk': 'text-score-skip',
};

/** The tooltip and screen-reader note for one show's tier. */
export function healthTierNote(ratio: number, costIsEstimate?: boolean | null): string {
  return `Recent average gross is ${ratio.toFixed(2)}x weekly break-even${costIsEstimate ? ' (break-even is our estimate)' : ''}`;
}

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
        designation for the whole run. It is the average weekly gross over the last 4 weeks divided by the show&apos;s
        weekly break-even. It needs the latest week and at least 3 of the 4, and leaves out partial preview weeks.
        Shows without enough weeks or a break-even figure get no label. &quot;(est.)&quot; marks an estimated break-even.
        A show listed in one of the sections above (Closing Watch, Closing Before Recouping, At Risk, Close to
        break-even) shows that section&apos;s name.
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
