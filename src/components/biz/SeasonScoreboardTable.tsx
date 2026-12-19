/**
 * The money email's season table on /biz (BRO-9568, owner Dec 18 "All three"): one row per show, so the
 * outcome rows add up to the shows opened, beside last season at the same date and last season whole,
 * then capital raised, paid back so far, and the projected openings and capital tiles.
 */
import { StatGrid } from '@/components/show-cards/StatGrid';
import type { SeasonScoreboard } from '@/lib/biz-season-money-types';

export default function SeasonScoreboardTable({ board }: { board: SeasonScoreboard }) {
  const rows = [...board.rows, ...board.capital];
  return (
    <div data-testid="season-scoreboard">
      <div className="card rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-gray-400 border-b border-white/10 bg-surface-overlay">
                <th scope="col" className="py-3 pl-3 sm:pl-4 pr-1 font-medium text-left"><span className="sr-only">Shows</span></th>
                {board.columns.map((c) => (
                  <th key={c.key} scope="col" className="py-3 px-1.5 sm:px-4 font-medium text-right text-xs sm:text-sm whitespace-nowrap">
                    {c.lines[0]}
                    <span className="block font-normal">{c.lines[1]}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={`${ri}-${r.label}`} className={`border-b border-white/5${ri === board.rows.length ? ' border-t border-white/10' : ''}`}>
                  <th scope="row" className="py-2.5 pl-3 sm:pl-4 pr-1 text-left font-normal text-gray-300">{r.label}</th>
                  {r.values.map((v, i) => (
                    <td key={board.columns[i].key} className={`py-2.5 px-1.5 sm:px-4 text-right tabular-nums whitespace-nowrap font-semibold ${board.columns[i].muted ? 'text-gray-400' : 'text-white'}`}>
                      {v ?? <span className="font-normal text-fg-muted">n/a</span>}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {board.projection && (
        <StatGrid
          columns={2}
          readable
          className="mt-3"
          stats={board.projection.map((t) => ({ label: t.label, value: t.value, subValue: t.sub ?? undefined }))}
        />
      )}
    </div>
  );
}
