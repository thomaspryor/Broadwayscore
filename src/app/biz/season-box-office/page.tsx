/**
 * /biz/season-box-office (BRO-9568, owner Dec 18 "All three"): the money email's season box office in
 * full: the season-so-far tiles, why gross moved, and every kind of show against the same kind last
 * season. Rebuilt with every site build, so it moves each week as the League's grosses land.
 */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { featureFlags } from '@/config/feature-flags';
import { BASE_URL } from '@/lib/seo';
import { bizOgImage } from '@/lib/biz-og';
import { getSeasonMoneyPanel } from '@/lib/biz-season-money';
import { formatDataDate } from '@/lib/biz-format';
import TopicPageShell from '@/components/biz/TopicPageShell';
import { SeasonBoxOfficeTiles, SeasonWhy, SeasonGroups } from '@/components/biz/SeasonBoxOffice';

const TITLE = 'Broadway Box Office This Season';
const DESCRIPTION = 'How much Broadway has grossed this season against last season, and why: crowds, ticket prices, and each kind of show against the same kind a year ago.';

export const metadata: Metadata = {
  title: { absolute: `${TITLE} | Profitability Scorecard` },
  description: DESCRIPTION,
  alternates: { canonical: `${BASE_URL}/biz/season-box-office` },
  openGraph: { images: [bizOgImage('home', TITLE)], title: TITLE, description: DESCRIPTION, url: `${BASE_URL}/biz/season-box-office` },
};

export default function SeasonBoxOfficePage() {
  if (!featureFlags.commercial) notFound();
  const { season, box } = getSeasonMoneyPanel();
  const through = box && box.last ? formatDataDate(box.last) ?? box.last : null;

  return (
    <TopicPageShell plain title={TITLE} sharePath="/biz/season-box-office" subtitle={through ? `The ${season} season so far, through the week ending ${through}` : 'The season so far'}>
      {box ? (
        <div className="space-y-4 mb-8">
          <SeasonBoxOfficeTiles box={box} />
          <SeasonWhy box={box} level="h2" />
          <SeasonGroups box={box} level="h2" />
        </div>
      ) : (
        <p className="text-gray-400 mb-8">This season&apos;s box office comparison is not ready yet.</p>
      )}
    </TopicPageShell>
  );
}
