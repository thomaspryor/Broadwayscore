/**
 * Season box office (BRO-9568, owner Dec 18 "All three"): the money email's "This season so far" tiles and
 * "Why gross moved", with the full "By how long shows have been running" breakdown on its own page.
 * Words and numbers come from the email's builder (scripts/money-monthly/season-words.js).
 */
import { StatGrid } from '@/components/show-cards/StatGrid';
import type { SeasonBoxOffice as Box } from '@/lib/biz-season-money-types';
import MoneyRuns from './MoneyRuns';

export function SeasonBoxOfficeTiles({ box }: { box: Box }) {
  return (
    <StatGrid
      columns={4}
      stats={box.tiles.map((t) => ({ label: t.label, value: t.value, subValue: t.sub ?? undefined }))}
    />
  );
}

export function SeasonWhy({ box, level = 'h3' }: { box: Box; level?: 'h2' | 'h3' }) {
  const H = level;
  return (
    <div className="card rounded-xl p-4 sm:p-5" data-testid="season-why">
      <H className="text-base font-semibold text-white">{box.whyHead}</H>
      {box.context && <p className="text-sm text-gray-400 mt-1.5 leading-relaxed">{box.context}</p>}
      {box.findings.length > 0 && (
        <ul className="mt-3 space-y-2.5">
          {box.findings.map((f, i) => (
            <li key={i} className="flex gap-2 text-sm leading-relaxed">
              <span className="text-brand" aria-hidden>&bull;</span>
              <span>
                <strong className="font-semibold text-white">{f.lead}</strong>{' '}
                <span className="text-gray-400">{f.body}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {box.overlapNote && <p className="text-xs text-fg-muted mt-3">{box.overlapNote}</p>}
    </div>
  );
}

export function SeasonGroups({ box, level = 'h3' }: { box: Box; level?: 'h2' | 'h3' }) {
  const H = level;
  return (
    <div className="card rounded-xl p-4 sm:p-5" data-testid="season-groups">
      <H className="text-base font-semibold text-white mb-1">{box.rowsHead}</H>
      <ul>
        {box.rows.map((r) => (
          <li key={r.key} className="py-3 border-b border-white/5">
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-sm text-white">{r.label}</span>
              <span className="text-sm font-bold text-white tabular-nums whitespace-nowrap">
                {r.amount}
                {r.pct && <span className="ml-1.5 text-xs font-normal text-fg-muted">{r.pct}</span>}
              </span>
            </div>
            <p className="text-xs sm:text-sm text-gray-400 leading-relaxed mt-1"><MoneyRuns runs={r.note} /></p>
          </li>
        ))}
        <li className="pt-3 flex items-baseline justify-between gap-3">
          <span className="text-sm font-bold text-white">Total</span>
          <span className="text-sm font-bold text-white tabular-nums">{box.total}</span>
        </li>
      </ul>
    </div>
  );
}
