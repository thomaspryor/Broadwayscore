// BRO-9787: index of made-up "unusual state" show pages.
// A page.dev.tsx route: it exists under `next dev` only (next.config.js
// pageExtensions), so it is never built or deployed. Each link opens the REAL
// show page rendered from a fake show in src/lib/dev-show-states/states.ts.
// visual-qa sweep: node scripts/visual-qa.mjs --url=http://localhost:3000 --paths=<the links below>
import Link from 'next/link';
import type { Metadata } from 'next';
import { DEV_SHOW_STATES, DEV_STATE_SLUG_PREFIX } from '@/lib/dev-show-states/states';

export const metadata: Metadata = {
  title: 'Unusual Show States (dev)',
  robots: { index: false, follow: false },
};

export default function DevShowStatesPage() {
  return (
    <main className="min-h-screen bg-surface text-white px-4 sm:px-6 py-8 max-w-4xl mx-auto">
      <header className="mb-8 pb-6 border-b border-white/10">
        <p className="text-xs uppercase tracking-wider text-white/60 mb-2">dev only · never deployed · made-up data</p>
        <h1 className="text-3xl sm:text-4xl font-bold mb-2">Unusual Show States</h1>
        <p className="text-white/70 max-w-2xl">
          Each link opens the real show page for a made-up show stuck in an awkward situation that may not exist
          on the live site today. Use these to check a show page change before it ships.
        </p>
      </header>
      <ol className="space-y-4" data-testid="dev-show-states">
        {DEV_SHOW_STATES.map((state, i) => {
          const href = `/show/${DEV_STATE_SLUG_PREFIX}${state.id}`;
          return (
            <li key={state.id} className="card p-5" data-state={state.id}>
              <div className="flex items-baseline gap-3 mb-1">
                <span className="text-white/40 text-sm tabular-nums">{i + 1}.</span>
                <Link href={href} className="text-lg font-semibold text-brand hover:underline">
                  {state.label}
                </Link>
              </div>
              <p className="text-white/70 text-sm mb-2">{state.why}</p>
              <p className="text-white/50 text-xs mb-1">Look for:</p>
              <ul className="list-disc list-inside text-white/60 text-xs space-y-0.5 mb-2">
                {state.lookFor.map(item => <li key={item}>{item}</li>)}
              </ul>
              <code className="text-xs text-white/40">{href}</code>
            </li>
          );
        })}
      </ol>
    </main>
  );
}
