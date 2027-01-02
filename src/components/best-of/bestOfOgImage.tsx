/**
 * Share card for the Best of 2026 pages (BRO-9170): title plus the Overall
 * Top 5 with poster thumbnails and overall numbers. Thumbnails are read from
 * public/ (no network), so the card renders the same in a static build.
 */
import path from 'path';
import fs from 'fs';
import { ImageResponse } from 'next/og';
import { localImageToDataUri } from '@/lib/og-image';
import { pngToOgJpegResponse } from '@/lib/og-jpeg';
import { interFontOption } from '@/lib/og-fonts';
import { getScoreTier } from '@/components/show-cards';
import { MARKET_BRAND } from '@/config/branding';
import { getBestOfLists, MARKETS, MODES, listHeading, type BestOfMarket, type BestOfMode } from './BestOfYear';

export const OG_SIZE = { width: 1200, height: 630 };

// Only the show-image subfolder: naming the public/ root would make Next trace all of public/ into the
// server bundle (src-no-traced-data-dir.test.mjs).
const SHOW_IMAGES_DIR = path.join(process.cwd(), 'public', 'images', 'shows');
const SHOW_IMAGES_PREFIX = '/images/shows/';

async function thumbDataUri(imagePath: string | null): Promise<string | null> {
  if (!imagePath || !imagePath.startsWith(SHOW_IMAGES_PREFIX)) return null;
  const file = path.join(SHOW_IMAGES_DIR, imagePath.split(/[?#]/)[0].slice(SHOW_IMAGES_PREFIX.length));
  if (!file.startsWith(SHOW_IMAGES_DIR + path.sep) || !fs.existsSync(file)) return null;
  return localImageToDataUri(file, { width: 160, height: 160, fit: 'cover' }, 80);
}

/** mode picks which list the card shows; without it the card is the hub's Overall Top 5. */
export async function renderBestOfOgImage(market: BestOfMarket, mode?: BestOfMode): Promise<Response> {
  const lists = getBestOfLists(market);
  const listMode: BestOfMode = mode ?? 'overall';
  const overall = lists[listMode];
  const scoreOf = (e: (typeof overall)[number]) => Math.round((listMode === 'critics' ? e.criticScore : listMode === 'audiences' ? e.audienceScore : e.overallScore) as number);
  const thumbs = await Promise.all(overall.map(e => thumbDataUri(e.thumbnail)));
  const fontOption = await interFontOption([600, 800]);
  const label = MARKETS[market].label;
  return pngToOgJpegResponse(new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', background: 'linear-gradient(135deg, #1a1a2e 0%, #0f0f14 100%)', fontFamily: 'Inter', color: '#ffffff', padding: '48px 56px' }}>
        <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', width: 400, paddingRight: 32 }}>
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <div style={{ display: 'flex', fontSize: 30, fontWeight: 600, color: '#9ca3af' }}>{label}</div>
            <div style={{ display: 'flex', fontSize: 84, fontWeight: 800, lineHeight: 1.0, letterSpacing: '-0.03em', marginTop: 8 }}>Best of</div>
            <div style={{ display: 'flex', fontSize: 84, fontWeight: 800, lineHeight: 1.0, letterSpacing: '-0.03em', color: '#d4a84b' }}>2026</div>
            <div style={{ display: 'flex', fontSize: 26, fontWeight: 600, color: '#d1d5db', marginTop: 24, lineHeight: 1.3 }}>{mode ? MODES[mode].tagline : 'Critics, audiences and the overall Top 5'}</div>
          </div>
          <div style={{ display: 'flex', fontSize: 30, fontWeight: 800 }}>
            {MARKETS[market].london
              ? <><span>{MARKET_BRAND['west-end'].logoPrefix}</span><span style={{ color: MARKET_BRAND['west-end'].emailColor, marginLeft: 8 }}>{MARKET_BRAND['west-end'].logoSuffix}</span></>
              : <><span style={{ color: '#d4a84b' }}>Broadway</span><span>Scorecard</span></>}
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, justifyContent: 'center' }}>
          <div style={{ display: 'flex', fontSize: 20, fontWeight: 600, color: '#9ca3af', letterSpacing: '0.08em', marginBottom: 12 }}>{(mode ? listHeading(mode) : MODES.overall.heading).toUpperCase()}</div>
          {overall.map((e, i) => {
            const n = scoreOf(e);
            // Critic tiers only color critic and overall numbers; audience scores render as grades on the site, so stay neutral.
            const tier = listMode === 'audiences' ? null : getScoreTier(n, market);
            return (
              <div key={e.id} style={{ display: 'flex', alignItems: 'center', background: 'rgba(255,255,255,0.05)', borderRadius: 16, padding: '8px 16px', marginBottom: i < overall.length - 1 ? 10 : 0 }}>
                <div style={{ display: 'flex', width: 36, fontSize: 30, fontWeight: 800, color: '#d4a84b' }}>{e.rank}</div>
                {thumbs[i] ? (
                  // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
                  <img src={thumbs[i] as string} width={64} height={64} style={{ borderRadius: 10, marginRight: 18 }} />
                ) : (
                  <div style={{ display: 'flex', width: 64, height: 64, borderRadius: 10, background: '#2a2a3a', marginRight: 18 }} />
                )}
                <div style={{ display: 'flex', flex: 1, fontSize: 28, fontWeight: 600, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', maxWidth: 440 }}>{e.title}</div>
                <div style={{ display: 'flex', fontSize: 38, fontWeight: 800, color: tier?.color || '#ffffff', marginLeft: 12 }}>{n}</div>
              </div>
            );
          })}
        </div>
      </div>
    ),
    { ...OG_SIZE, ...fontOption },
  ));
}
