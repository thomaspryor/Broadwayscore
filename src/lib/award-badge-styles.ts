// Award Score medal colors: the ONE source for every place an Award Score
// badge is drawn. AwardScoreBadge.tsx (site) and the newsletter badge PNG
// route (src/app/api/newsletter-badge/route.tsx) both read this table.
//
// Why it exists (BRO-9682): the email route kept its own copy of the
// pre-May-2026 look (dark disc + colored ring) after the site moved to solid
// gold/silver/bronze medals, so a silver "Decorated" show reached readers as a
// dark grey circle that read like an off-brand critic badge. One table means
// a site change reaches the email automatically.
// Guard: tests/unit/award-badge-single-source.test.mjs.

export type AwardTierId = 'sweeper' | 'decorated' | 'honored' | 'in-the-hunt' | 'nominated' | 'eligible';

export interface AwardMedalStyle {
  fillBg: string;      // CSS background (gradient or translucent fill)
  ring: string;        // CSS border shorthand
  textColor: string;   // score digit color
  glow: string;        // CSS box-shadow ('none' for subdued tiers)
  shimmer?: boolean;   // medal tiers get the light-sweep on the site
}

export const AWARD_MEDAL_STYLES: Record<AwardTierId, AwardMedalStyle> = {
  // Medal tiers (gold / silver / bronze)
  sweeper: {
    fillBg: 'linear-gradient(135deg, #C9A227 0%, #F7D560 30%, #FFF1B5 50%, #F7D560 70%, #C9A227 100%)',
    ring: '2px solid rgba(255, 232, 117, 0.85)',
    textColor: '#451a03', // tailwind amber-950
    glow: '0 0 16px rgba(247, 213, 96, 0.4), inset 0 1px 3px rgba(255,255,255,0.4)',
    shimmer: true,
  },
  decorated: {
    fillBg: 'linear-gradient(135deg, #9a9a9a 0%, #D0D0D0 30%, #F0F0F0 50%, #D0D0D0 70%, #9a9a9a 100%)',
    ring: '2px solid rgba(240, 240, 240, 0.7)',
    textColor: '#111827', // tailwind gray-900
    glow: '0 0 14px rgba(200,200,200,0.3), inset 0 1px 3px rgba(255,255,255,0.4)',
    shimmer: true,
  },
  honored: {
    fillBg: 'linear-gradient(135deg, #8a4a23 0%, #C2773A 30%, #D89668 50%, #C2773A 70%, #8a4a23 100%)',
    ring: '2px solid rgba(216, 150, 104, 0.75)',
    textColor: '#451a03', // tailwind amber-950
    glow: '0 0 14px rgba(194, 119, 58, 0.35), inset 0 1px 3px rgba(255,200,150,0.3)',
    shimmer: true,
  },
  // Subdued outlined tiers
  'in-the-hunt': {
    fillBg: 'rgba(255, 255, 255, 0.04)',
    ring: '1.5px solid rgba(255, 255, 255, 0.35)',
    textColor: 'rgba(255, 255, 255, 0.8)',
    glow: 'none',
  },
  nominated: {
    fillBg: 'rgba(255, 255, 255, 0.03)',
    ring: '1.5px solid rgba(255, 255, 255, 0.22)',
    textColor: 'rgba(255, 255, 255, 0.55)',
    glow: 'none',
  },
  eligible: {
    fillBg: 'transparent',
    ring: '1.5px dashed rgba(255, 255, 255, 0.18)',
    textColor: 'rgba(255, 255, 255, 0.4)',
    glow: 'none',
  },
};

// Tony/Olivier nominations out, ceremony not yet held: neutral white outline,
// no tier color until winners are announced.
export const AWARD_PRE_CEREMONY_STYLE: AwardMedalStyle = {
  fillBg: 'transparent',
  ring: '1.5px solid rgba(255, 255, 255, 0.35)',
  textColor: '#ffffff',
  glow: 'none',
};

export function isAwardTierId(id: unknown): id is AwardTierId {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(AWARD_MEDAL_STYLES, id);
}

/** Same selection rule the site badge uses. */
export function awardMedalStyle(tier: AwardTierId, score: number, inProgress: boolean): AwardMedalStyle {
  if (inProgress && score > 0) return AWARD_PRE_CEREMONY_STYLE;
  return score > 0 ? AWARD_MEDAL_STYLES[tier] : AWARD_MEDAL_STYLES.eligible;
}

/**
 * Split a medal's CSS border shorthand into parts a renderer without full CSS
 * (satori, the newsletter PNG) can use. Every ring in the tables above must
 * parse; tests/unit/award-badge-single-source.test.mjs checks that.
 */
export function parseAwardRing(ring: string): { width: number; style: 'solid' | 'dashed'; color: string } | null {
  const m = /^([\d.]+)px\s+(solid|dashed)\s+(.+)$/.exec(ring.trim());
  return m ? { width: parseFloat(m[1]), style: m[2] as 'solid' | 'dashed', color: m[3] } : null;
}
