'use client';
/** One quiet line at the top of Seen when a show was seen on this day in an earlier year (BRO-10232). */
import Link from 'next/link';
import MiniStars from '@/components/user/Stars';
import { yearAgoLead } from '@/lib/stats/year-ago';

export interface YearAgoShow {
  id: string;
  title: string;
  href: string;
  rating: number;
}

export default function YearAgoLine({ years, shows }: { years: number; shows: YearAgoShow[] }) {
  return (
    <p data-testid="year-ago" className="ph-no-capture mb-4 text-sm text-gray-400">
      {yearAgoLead(years)} you saw{' '}
      {shows.map((s, i) => (
        <span key={s.id}>
          {i > 0 && (i === shows.length - 1 ? ' and ' : ', ')}
          <Link href={s.href} className="font-semibold text-white underline decoration-white/30 underline-offset-4 hover:text-brand">
            {s.title}
          </Link>
          {s.rating > 0 && (
            <>
              {/* A space, not a margin: it vanishes when the stars wrap to a new line. */}
              {' '}
              <span className="inline-flex align-[-2px]" role="img" aria-label={`${s.rating} out of 5 stars`}>
                <MiniStars rating={s.rating} size="sm" filledOnly />
              </span>
            </>
          )}
        </span>
      ))}
    </p>
  );
}
