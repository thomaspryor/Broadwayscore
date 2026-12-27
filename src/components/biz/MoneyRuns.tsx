import Link from 'next/link';
import { sitePath, type MoneyRun } from '@/lib/biz-season-money-types';

/** Text from the money email's builder: plain, bold, or a show link (BRO-9568). */
export default function MoneyRuns({ runs }: { runs: MoneyRun[] }) {
  return (
    <>
      {runs.map((r, i) => {
        if (typeof r === 'string') return <span key={i}>{r}</span>;
        if ('b' in r) return <strong key={i} className="font-semibold text-white">{r.b}</strong>;
        return (
          <Link key={i} href={sitePath(r.a.url)} className="text-gray-200 underline decoration-white/30 underline-offset-4 py-1.5 hover:text-white">
            {r.a.title}
          </Link>
        );
      })}
    </>
  );
}
