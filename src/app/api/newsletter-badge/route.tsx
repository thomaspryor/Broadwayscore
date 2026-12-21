import { ImageResponse } from 'next/og';
import { interFontOption } from '@/lib/og-fonts';
import { NextRequest } from 'next/server';
import { awardMedalStyle, isAwardTierId, parseAwardRing } from '@/lib/award-badge-styles';
import { BADGE_RENDER_VERSION } from '@/lib/newsletter-badge-version';

export const runtime = 'edge';

// Renders the newsletter's score badges (BRO-1392) as flat PNGs instead of
// styled <div>s. Gmail iOS dark mode force-inverts the newsletter's dark
// design to a light background; badge backgrounds resist inversion but badge
// TEXT color still flips, breaking contrast per badge. No CSS hardening can
// stop this — Gmail repaints AFTER any of our color-scheme/[data-ogsc] rules
// apply (see scripts/newsletter/generate.mjs). A raster image is immune:
// Gmail can't recolor pixels baked into a PNG.
//
// Public + unauthenticated, so colors come from a fixed `tier` ID rather than
// raw CSS strings — mirrors src/app/api/og/route.tsx's SCORE_COLORS
// precedent. Values must stay in sync with scoreTier() in
// scripts/newsletter/generate.mjs (that Node function is canonical; this is
// the edge-runtime render target it points at).
const TIER_COLORS: Record<string, { bg: string; text: string; border?: string }> = {
  gold: { bg: 'linear-gradient(135deg,#DAA520 0%,#FFD700 30%,#FFF0A0 50%,#FFD700 70%,#DAA520 100%)', text: '#1a1a1a', border: '#C8960E' },
  rec: { bg: '#22c55e', text: '#ffffff' },
  worth: { bg: '#14b8a6', text: '#ffffff' },
  skip: { bg: '#d97706', text: '#1a1a1a' },
  miss: { bg: '#ef4444', text: '#ffffff' },
};
const TBD_COLORS: { bg: string; text: string; border?: string } = { bg: '#2a2a38', text: '#9ca3af' };

// BRO-3555 — same bug class as BRO-1392 (Gmail iOS dark mode inverts CSS
// text color against a bg it can't invert), for the two other badge shapes
// in the newsletter that used a colored <div> + separately-styled text:
// Social Buzz rank boxes (rankBadgeColor()) and Award Score Movers medals
// (awardBadgeBox()) in scripts/newsletter/generate.mjs. A `tierId` selects a
// fixed row (RANK_COLORS here; award medals from src/lib/award-badge-styles.ts),
// never raw colors, on this public unauthenticated endpoint.
const RANK_COLORS: Record<string, { bg: string; text: string }> = {
  top10: { bg: '#f59e0b', text: '#1f2937' },
  top20: { bg: '#f97316', text: '#ffffff' },
  top40: { bg: '#10b981', text: '#ffffff' },
  top60: { bg: '#3b82f6', text: '#ffffff' },
  rest: { bg: '#475569', text: '#cbd5e1' },
  none: { bg: '#374151', text: '#9ca3af' },
};

// Award Score medal: colors come from src/lib/award-badge-styles.ts, the same
// table the site's AwardScoreBadge reads, so the email medal matches the site
// (BRO-9682; the old private ring-color table here drifted after the site's
// May 2026 medal redesign and painted silver shows dark grey).
// Translucent fills are baked over the newsletter card color so the PNG stays
// opaque inside the circle: Gmail dark mode can't change what shows through
// (Codex adversarial review, BRO-3555).
const AWARD_CARD_BG = '#1a1a24';

// Server-side render scale for retina sharpness — the <img> tag pins
// width/height to the nominal CSS `size`, so this only affects pixel density.
const RENDER_SCALE = 2;

// The newsletter body is set in Inter; @vercel/og inherits no font, so the
// badge loads it explicitly (src/lib/og-fonts.ts, shared with the link-preview
// images). Both weights ship because the three badge shapes did NOT share one:
// the pre-PNG <div>s were font-weight:700 for the score badge and the award
// ring, but 800 for the Social Buzz rank box. Registering only one weight would
// make satori synthesize the other, which is how the score badge ended up at
// 800 in the first place.
const BADGE_WEIGHTS = [700, 800] as const;

const FONT_FAMILY = 'Inter, sans-serif';

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  const n = raw == null ? NaN : parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// A badge URL asking for a newer version was built by newsletter code ahead
// of this deployment, e.g. a draft generated in the ~10
// minutes before a deploy goes live. Caching that response would pin the
// wrong pixels under that URL for a year (BRO-9682, Dec 20 2026: v=3 medal
// URLs fetched from the pre-deploy route cached the old grey disc), so it is
// served uncached and the next fetch after the deploy gets the right image.
// BADGE_RENDER_VERSION lives in src/lib/newsletter-badge-version.ts.
export async function GET(request: NextRequest) {
  const res = await renderBadge(request);
  // Only a NEWER version than this deployment is unsafe to cache. Missing or
  // older versions (unversioned email-components URLs, old emails) keep the
  // normal year-long cache, as before.
  const v = Number(new URL(request.url).searchParams.get('v'));
  if (!(Number.isFinite(v) && v > Number(BADGE_RENDER_VERSION))) return res;
  const headers = new Headers(res.headers);
  headers.set('cache-control', 'no-store');
  return new Response(res.body, { status: res.status, headers });
}

async function renderBadge(request: NextRequest): Promise<Response> {
  const sp = new URL(request.url).searchParams;
  const kind = sp.get('kind');

  if (kind === 'rank') {
    const rawId = sp.get('tier');
    const position = clampInt(sp.get('pos'), NaN, 1, 999);
    const hasPosition = Number.isFinite(position);
    // Color tracks hasPosition, not just tier — same contract as the score
    // badge's hasScore coupling below. A valid tier id with a garbage/missing
    // `pos` used to render that tier's color next to a "#?" label, a
    // confusing hybrid (Codex adversarial review, BRO-3555, mirroring the
    // ship-check catch already applied to the score path).
    const tierId = hasPosition && rawId && Object.prototype.hasOwnProperty.call(RANK_COLORS, rawId) ? rawId : 'none';
    const colors = RANK_COLORS[tierId];
    const label = hasPosition ? `#${position}` : '#?';
    const size = clampInt(sp.get('size'), 36, 8, 200);
    const fontSize = clampInt(sp.get('fontSize'), Math.round(size * 0.4), 4, 120);
    const radius = clampInt(sp.get('radius'), 8, 0, 100);
    const px = size * RENDER_SCALE;
    return new ImageResponse(
      (
        <div
          style={{
            width: px,
            height: px,
            borderRadius: radius * RENDER_SCALE,
            background: colors.bg,
            color: colors.text,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: fontSize * RENDER_SCALE,
            // 800, not 700 — the rank box's pre-PNG <div> was the one badge
            // shape that used 800 (generate.mjs, removed in 07677f3fbb3).
            fontWeight: 800,
            fontFamily: FONT_FAMILY,
          }}
        >
          {label}
        </div>
      ),
      { width: px, height: px, ...(await interFontOption(BADGE_WEIGHTS)) }
    );
  }

  if (kind === 'award') {
    const rawId = sp.get('tier');
    const scoreRaw = clampInt(sp.get('score'), NaN, 0, 999);
    const hasScoreVal = Number.isFinite(scoreRaw);
    // Ring color tracks hasScoreVal, same coupling as the rank branch above —
    // a garbage/missing `score` now falls all the way back to the neutral
    // "eligible" ring instead of keeping a real tier's ring color next to an
    // em-dash label (Codex adversarial review, BRO-3555).
    const tierId = hasScoreVal && isAwardTierId(rawId) ? rawId : 'eligible';
    // `pre=1`: nominations out, ceremony not held. Same neutral outline the
    // site shows in that window (awardMedalStyle in award-badge-styles.ts).
    const medal = awardMedalStyle(tierId, hasScoreVal ? scoreRaw : 0, sp.get('pre') === '1');
    // Gradient medals paint their own fill; translucent/transparent tiers
    // layer over the opaque card color (backgroundColor under backgroundImage).
    const fill = medal.fillBg === 'transparent' ? 'rgba(0,0,0,0)' : medal.fillBg;
    const medalImage = fill.startsWith('linear-gradient') ? fill : `linear-gradient(${fill}, ${fill})`;
    // Every shared ring parses (guarded by award-badge-single-source.test.mjs);
    // the fallback only covers a future unparseable value.
    const ring = parseAwardRing(medal.ring) || { width: 1.5, style: 'solid', color: 'rgba(255,255,255,0.35)' };
    const label = hasScoreVal && scoreRaw > 0 ? String(scoreRaw) : '–';
    const size = clampInt(sp.get('size'), 40, 8, 200);
    const fontSize = clampInt(sp.get('fontSize'), Math.round(size * 0.36), 4, 120);
    const px = size * RENDER_SCALE;
    return new ImageResponse(
      (
        <div
          style={{
            width: px,
            height: px,
            borderRadius: px,
            backgroundColor: AWARD_CARD_BG,
            backgroundImage: medalImage,
            color: medal.textColor,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: fontSize * RENDER_SCALE,
            fontWeight: 700,
            fontFamily: FONT_FAMILY,
            border: `${ring.width * RENDER_SCALE}px ${ring.style} ${ring.color}`,
          }}
        >
          {label}
        </div>
      ),
      { width: px, height: px, ...(await interFontOption(BADGE_WEIGHTS)) }
    );
  }

  const tierId = sp.get('tier');
  // hasOwnProperty guard, not a bare `TIER_COLORS[tierId]` truthy check —
  // `?tier=__proto__`/`constructor`/`toString` etc. otherwise resolves to an
  // inherited Object.prototype value (truthy, but with no bg/text of its
  // own), defeating the "malformed input -> safe TBD fallback" contract on
  // this public, unauthenticated endpoint (ship-check catch).
  const tier = tierId && Object.prototype.hasOwnProperty.call(TIER_COLORS, tierId) ? TIER_COLORS[tierId] : null;
  const scoreRaw = clampInt(sp.get('score'), NaN, 0, 999);
  const hasScore = tier != null && Number.isFinite(scoreRaw);
  const label = hasScore ? String(scoreRaw) : 'TBD';

  const size = clampInt(sp.get('size'), 64, 8, 200);
  const fontSize = clampInt(sp.get('fontSize'), Math.round(size * 0.42), 4, 120);
  const radius = clampInt(sp.get('radius'), 12, 0, 100);

  // Colors track hasScore, not just tier — `?tier=gold` with no/garbage
  // `score` used to render a gold-colored box that read "TBD", a confusing
  // hybrid state (ship-check catch). Any malformed request now falls all the
  // way back to the plain gray TBD styling.
  const colors = hasScore && tier ? tier : TBD_COLORS;
  const px = size * RENDER_SCALE;

  return new ImageResponse(
    (
      <div
        style={{
          width: px,
          height: px,
          borderRadius: radius * RENDER_SCALE,
          background: colors.bg,
          color: colors.text,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: fontSize * RENDER_SCALE,
          fontWeight: 700,
            fontFamily: FONT_FAMILY,
          // satori calls .trim() on `border` unconditionally while resolving
          // styles, so an explicit `undefined` here (as opposed to omitting
          // the key) throws "Cannot read properties of undefined (reading
          // 'trim')" and crashes the render — only ever surfaced on non-gold
          // tiers, since gold is the only one that sets a real border string.
          border: colors.border ? `${2 * RENDER_SCALE}px solid ${colors.border}` : '0px solid transparent',
        }}
      >
        {label}
      </div>
    ),
    { width: px, height: px, ...(await interFontOption(BADGE_WEIGHTS)) }
  );
}
