import { ShowListCard } from '@/components/show-cards';
import type { ShowCardShow } from '@/components/show-cards';

export interface AudienceScorecardRow {
  show: ShowCardShow;
  /** Active audience reviews behind the grade, shown under the title. */
  reviewCount: number;
}

/**
 * Ranked rows of the audience scorecards (/audience-buzz, /west-end/audience-buzz):
 * the same show card as every other list (poster, title, square audience grade),
 * best grade first. Replaced a text-only table with its own grade pill (BRO-9614).
 */
export function AudienceScorecardList({ rows }: { rows: AudienceScorecardRow[] }) {
  return (
    <div className="space-y-3" data-testid="audience-scorecard-list">
      {rows.map(({ show, reviewCount }, index) => (
        <ShowListCard
          key={show.id}
          show={show}
          index={index}
          rank={index + 1}
          variant="compact"
          scoreMode="audience"
          priorityFirstImage={index === 0}
          metaSlot={<span className="whitespace-nowrap">{reviewCount.toLocaleString()} {reviewCount === 1 ? 'review' : 'reviews'}</span>}
        />
      ))}
    </div>
  );
}
