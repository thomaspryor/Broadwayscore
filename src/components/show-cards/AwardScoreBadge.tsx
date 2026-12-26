import type { TierBadge } from '@/lib/awards-scoring';
import { awardMedalStyle } from '@/lib/award-badge-styles';

interface AwardScoreBadgeProps {
  score: number;
  badge: TierBadge;
  inProgress: boolean;
  size?: 'sm' | 'md' | 'lg';
}

// Award badge — round "medal" treatment (2026-05-17 v2):
//   • Top 3 tiers = Olympic medals (gold / silver / bronze) with metallic
//     gradients + shimmer light-sweep (same shimmer as critic .score-must-see).
//   • Bottom 3 tiers = subdued outlined circles (no fill, faint white border),
//     dashed for Eligible so it reads as "potential, not realized."
//   • inProgress (Tony season open) = subtle whole-badge breathing animation
//     via `award-breathe` keyframe in globals.css. Replaces the prior asterisk
//     overlay — the breath IS the "score is alive" signal.
//
// Distinct shape (circle) keeps award badges visually separate from critic
// ScoreBadge (rounded squares) so they don't read as the same thing on the
// /award-score leaderboard. Gold/silver/bronze palette decouples from the
// critic gold/emerald/teal so the two systems never collide.

// Colors live in src/lib/award-badge-styles.ts, shared with the newsletter
// badge PNG so the email medal can never drift from this one (BRO-9682).
// Only the tier-name label class (used by cards) stays here.
const TIER_LABEL_CLASS: Record<TierBadge, string> = {
  sweeper: 'text-amber-400',
  decorated: 'text-gray-300',
  honored: 'text-orange-400',
  'in-the-hunt': 'text-gray-300',
  nominated: 'text-gray-400',
  eligible: 'text-fg-muted',
};

const TIER_LABEL: Record<TierBadge, string> = {
  sweeper: 'Sweeper',
  decorated: 'Decorated',
  honored: 'Honored',
  'in-the-hunt': 'In the Hunt',
  nominated: 'Nominated',
  eligible: 'Eligible',
};

export function getAwardTierLabelClass(badge: TierBadge, score: number): string {
  return score > 0 ? TIER_LABEL_CLASS[badge] : TIER_LABEL_CLASS.eligible;
}

export function AwardScoreBadge({ score, badge, inProgress, size = 'lg' }: AwardScoreBadgeProps) {
  const styles = awardMedalStyle(badge, score, inProgress);
  const label = inProgress && badge === 'nominated' ? 'In the Hunt' : TIER_LABEL[badge];

  const sizeBox = size === 'lg' ? 'w-16 h-16 sm:w-20 sm:h-20' : size === 'md' ? 'w-14 h-14 lg:w-[68px] lg:h-[68px]' : 'w-11 h-11 lg:w-[68px] lg:h-[68px]';
  const sizeText = size === 'lg' ? 'text-3xl' : size === 'md' ? 'text-2xl lg:text-3xl' : 'text-lg lg:text-3xl';

  // inProgress → whole badge breathes (replaces prior asterisk). Uses the
  // `award-breathe` keyframe defined in globals.css.
  const breatheStyle = inProgress && score > 0
    ? { animation: 'award-breathe 2.5s ease-in-out infinite' }
    : undefined;

  return (
    <div
      className={`${sizeBox} rounded-full flex items-center justify-center font-bold ${sizeText} relative overflow-hidden`}
      style={{
        background: styles.fillBg,
        color: styles.textColor,
        border: styles.ring,
        boxShadow: styles.glow,
        ...breatheStyle,
      }}
      aria-label={inProgress && score > 0 ? `Provisional Award Score ${score}: ${label}` : `Award Score ${score}: ${label}`}
    >
      {styles.shimmer && (
        // Animated light-sweep, mirrors .score-must-see::before in globals.css.
        // The @keyframes shimmer rule is defined in globals.css.
        <span
          aria-hidden
          style={{
            position: 'absolute',
            top: 0,
            left: '-100%',
            width: '100%',
            height: '100%',
            background: 'linear-gradient(90deg, transparent, rgba(255,255,255,0.35), transparent)',
            animation: 'shimmer 2.5s infinite',
            pointerEvents: 'none',
          }}
        />
      )}
      <span className="leading-none relative">{score > 0 ? score : '–'}</span>
    </div>
  );
}

export { TIER_LABEL as AWARD_TIER_LABEL };
