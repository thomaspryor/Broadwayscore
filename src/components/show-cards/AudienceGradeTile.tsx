import { getAudienceGrade } from '@/lib/audience-grade-utils';
import { SCORE_BOX_SIZE_CLASSES, type ScoreBoxSize } from './ScoreBadge';

/**
 * Square audience letter-grade tile (A+ gets the shared gold treatment). Sizes match ScoreBadge's,
 * so pass the same size as the critic badge beside it (BRO-9211).
 */
export function AudienceGradeTile({ score, size = 'md' }: { score: number | null; size?: ScoreBoxSize }) {
  const g = getAudienceGrade(score);
  const isAplus = g.grade === 'A+';
  return (
    <div
      className={`${SCORE_BOX_SIZE_CLASSES[size]} flex items-center justify-center font-bold shadow-sm ${isAplus ? 'audience-top-grade' : ''}`}
      style={isAplus ? undefined : { backgroundColor: g.color, color: g.textColor }}
      title={g.tooltip}
      aria-label={`Audience grade ${g.grade}`}
    >
      {g.grade}
    </div>
  );
}
