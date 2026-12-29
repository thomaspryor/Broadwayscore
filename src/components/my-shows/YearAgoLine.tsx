'use client';
/** One quiet line at the top of Seen when a show was seen on this day in an earlier year (BRO-10232). */
import Link from 'next/link';
import MiniStars from '@/components/user/Stars';
import { yearAgoLead } from '@/lib/year-ago';

export default function YearAgoLine({ years, shows }: { years: number; shows: { id: string; title: string; href: string; rating: number }[] }) {
  return (
    <p data-testid="year-ago" className="mb-4 text-sm text-gray-400">
      {yearAgoLead(years)} you saw{' '}
      {shows.map((s, i) => (
        <span key={s.id}>
          {i > 0 && (i === shows.length - 1 ? ' and ' : ', ')}
          <Link href={s.href} className="font-semibold text-white hover:text-brand">{s.title}</Link>
          {s.rating > 0 && <span className="inline-flex align-middle ml-1.5"><MiniStars rating={s.rating} size="sm" filledOnly /></span>}
        </span>
      ))}
    </p>
  );
}
