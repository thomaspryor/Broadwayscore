import type { getBizMarketPulse } from '@/lib/data-commercial';
import { MarketMovers } from '@/components/box-office/MarketStories';
import { MOVER_MIN_PCT } from '@/lib/box-office-market';

type Pulse = NonNullable<ReturnType<typeof getBizMarketPulse>>;

function weekLabel(week: string): string {
  return new Date(`${week}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

/** Weekly seat fill and changes in gross, using the reported Broadway figures. */
export default function MarketPulse({ pulse }: { pulse: Pulse | null }) {
  if (!pulse || (!pulse.fill && !pulse.movers.gains.length && !pulse.movers.drops.length)) return null;
  return (
    <section className="mb-10" aria-labelledby="market-pulse-heading">
      <h2 id="market-pulse-heading" className="text-xl font-bold text-white mb-3">This week on Broadway</h2>
      <p className="text-sm text-gray-400 mb-4">Week ending {weekLabel(pulse.week)}</p>
      {pulse.fill && (
        <div className="card p-4 sm:p-6 mb-4">
          <h3 className="text-sm font-semibold text-gray-300">Market health: seats filled</h3>
          <p className="text-3xl font-bold text-white tabular-nums mt-2">{pulse.fill.pct.toFixed(1)}%</p>
          <p className="text-sm text-gray-400 mt-2">
            Tickets sold divided by seats offered across {pulse.fill.shows} reporting shows with both figures.
          </p>
        </div>
      )}
      {(pulse.movers.gains.length > 0 || pulse.movers.drops.length > 0) && (
        <p className="text-sm text-gray-400 mb-3">Ranked by the dollar change in weekly gross among shows that moved at least {MOVER_MIN_PCT}% for reasons other than a schedule change (more or fewer performances); percentages show the size of each change.</p>
      )}
      <MarketMovers movers={pulse.movers} />
    </section>
  );
}
