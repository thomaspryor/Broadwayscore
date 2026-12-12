import { getAudienceGrade } from '@/lib/audience-grade-utils';

/** Compact square audience letter-grade tile (A+ gets the shared gold treatment). */
export function AudienceGradeTile({ score, small }: { score: number | null; small?: boolean }) {
  const g = getAudienceGrade(score);
  const isAplus = g.grade === 'A+';
  return (
    <div
      className={`${small ? 'w-10 h-10 text-base' : 'w-11 h-11 text-lg'} rounded-lg flex items-center justify-center font-bold shadow-sm ${isAplus ? 'audience-top-grade' : ''}`}
      style={isAplus ? undefined : { backgroundColor: g.color, color: g.textColor }}
      title={g.tooltip}
      aria-label={`Audience grade ${g.grade}`}
    >
      {g.grade}
    </div>
  );
}
