import type { TimelineRow } from '@/lib/show-timeline';

/** Filled = it happened, ring = the end date moved, grey = still to come. */
function Dot({ row, past }: { row: TimelineRow; past: boolean }) {
  const look = !past
    ? 'bg-surface-raised border-2 border-white/20'
    : row.kind === 'extension'
      ? 'bg-surface-raised border-2 border-brand'
      : 'bg-brand';
  return <span aria-hidden className={`relative mt-1 shrink-0 rounded-full w-3 h-3 ${look}`} />;
}

function Line({ row, next, today }: { row: TimelineRow; next?: string; today: string }) {
  const past = row.at <= today;
  const body = row.folded ? (
    <details className="group flex-1 min-w-0 text-sm">
      <summary className="block -my-2 py-2 cursor-pointer list-none [&::-webkit-details-marker]:hidden leading-5 text-brand">
        {row.title}
        <svg aria-hidden className="inline-block ml-1.5 w-3.5 h-3.5 transition-transform group-open:rotate-180" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" /></svg>
        {row.note && <span className="block mt-0.5 text-xs text-fg-muted">{row.note}</span>}
      </summary>
      <ol className="m-0 mt-4 p-0 pl-2 border-l border-white/10 list-none space-y-3">
        {row.folded.map((f) => <li key={f.at + f.title}><Words row={f} strong={false} nested /></li>)}
      </ol>
    </details>
  ) : (
    <div className="flex-1 min-w-0 text-sm"><Words row={row} strong={row.kind !== 'extension'} /></div>
  );
  return (
    <li className="relative flex gap-3 pb-4 last:pb-0">
      {next && <span aria-hidden className={`absolute left-[5px] top-3 bottom-[-4px] w-0.5 ${next <= today ? 'bg-brand' : 'bg-white/10'}`} />}
      <Dot row={row} past={past} />
      {body}
    </li>
  );
}

/** Title and date share the first line; the note runs the full width under both. */
function Words({ row, strong, nested = false }: { row: TimelineRow; strong: boolean; nested?: boolean }) {
  // The fold's own line already says its dates are announcements.
  const announced = row.kind === 'extension' && !!row.date && !nested && !row.note?.startsWith('Announced');
  return (
    <>
      <div className="flex justify-between gap-2">
        <p className={`m-0 min-w-0 leading-5 text-white ${strong ? 'font-semibold' : ''}`}>
          {row.href ? <a href={row.href} className="py-2 hover:text-brand underline decoration-white/30 underline-offset-2">{row.title}<svg aria-hidden className="inline-block ml-1 mb-0.5 w-3 h-3" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" /></svg></a> : row.title}
        </p>
        {row.date && <span className="shrink-0 leading-5 text-fg-muted tabular-nums">{row.date}</span>}
      </div>
      {(row.note || announced) && (
        <p className="m-0 mt-0.5 flex justify-between gap-2 text-xs text-fg-muted"><span>{row.note}</span>{announced && <span className="shrink-0">announced</span>}</p>
      )}
    </>
  );
}

/**
 * The run as dated lines (BRO-10430). Rows come ready to print from getShowTimeline, which the app's
 * show file uses too.
 */
export default function ShowTimeline({ rows, today, running }: { rows: TimelineRow[]; today: string; running: boolean }) {
  const now = running ? rows.findIndex((r) => r.at > today) : -1;
  const at = now < 0 ? rows.length : now;
  const line = (r: TimelineRow, i: number, all: TimelineRow[]) => (
    <Line key={r.at + r.title} row={r} next={all[i + 1]?.at} today={today} />
  );
  const before = rows.slice(0, at);
  const after = rows.slice(at);
  return (
    <section className="card p-5 sm:p-6 mb-8" aria-labelledby="show-timeline-heading" data-testid="show-timeline">
      <h2 id="show-timeline-heading" className="text-xs font-bold uppercase tracking-[0.12em] text-gray-400 leading-none m-0 mb-4">Timeline</h2>
      <ol className="m-0 p-0 list-none">
        {before.map((r, i) => <Line key={r.at + r.title} row={r} next={before[i + 1]?.at ?? (running ? today : undefined)} today={today} />)}
        {running && (
          <li className="relative flex gap-3 pb-4 last:pb-0">
            {after.length > 0 && <span aria-hidden className="absolute left-[5px] top-3 bottom-[-4px] w-0.5 bg-white/10" />}
            <span aria-hidden className="relative mt-1 shrink-0 rounded-full w-3 h-3 bg-status-open" />
            <p className="m-0 text-sm leading-5 font-semibold text-status-open">Today</p>
          </li>
        )}
        {after.map(line)}
      </ol>
    </section>
  );
}
