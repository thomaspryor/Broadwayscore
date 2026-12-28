// Limited Run pill for shows with a fixed, short engagement. Shared by the
// redesigned hero and the legacy header so both render the same badge.
import { showsLimitedRun } from '@/lib/hero-status-pill';

/** Takes the show, not a flag, so no caller can forget that a closed run drops the pill (BRO-9795). */
export default function LimitedRunBadge({ show }: { show: { limitedRun?: boolean | null; status: string } }) {
  if (!showsLimitedRun(show)) return null;
  return (
    <span className="inline-flex items-center px-2.5 py-1 rounded-full text-[10px] leading-none font-semibold uppercase tracking-wide bg-rose-500/15 text-rose-400 border border-rose-500/30">
      LIMITED RUN
    </span>
  );
}
