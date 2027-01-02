import { ImageResponse } from 'next/og';
import { pngToOgJpegResponse } from '@/lib/og-jpeg';
import { fetchImageDataUri } from '@/lib/og-image';
import { interFontOption } from '@/lib/og-fonts';
import { getShowById } from '@/lib/data-core';
import { MARKET_BRAND } from '@/config/branding';
import { collectionMarket } from '../../../../scripts/lib/collection-market';
import { getAllCollections, getCollection, getCollectionTally } from '@/lib/data-collections';

// Share-sheet card for a collection page (BRO-9163): title, list counts and the
// top five of the tally with poster thumbnails and Year-End Points.
export const alt = 'Critics’ year-end lists, tallied';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/jpeg';
export const revalidate = 86400;

export function generateStaticParams() {
  return getAllCollections().map(c => ({ slug: c.slug }));
}

const BRAND = '#d4a373';
const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

export default async function CollectionOGImage({ params: pendingParams }: { params: Promise<{ slug: string }> }) {
  const { slug } = await pendingParams;
  const collection = getCollection(slug);
  const fontOption = await interFontOption([400, 700, 800]);
  if (!collection) {
    return pngToOgJpegResponse(new ImageResponse(
      <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#0f0f14', color: '#fff', fontFamily: 'Inter', fontSize: 72, fontWeight: 800 }}>Broadway Scorecard</div>,
      { ...size, ...fontOption },
    ));
  }
  const tally = getCollectionTally(collection);
  const wordmark = MARKET_BRAND[collectionMarket(collection).brandMarket as keyof typeof MARKET_BRAND];
  const top = tally.rows.slice(0, 5);
  const thumbs = await Promise.all(top.map(async r => {
    const show = r.showId ? getShowById(r.showId) : null;
    const p = show?.images?.thumbnail || show?.images?.poster;
    return p ? fetchImageDataUri(p, 256) : null;
  }));
  const maxPoints = Math.max(1, ...top.map(r => r.points));

  return pngToOgJpegResponse(new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', background: '#0f0f14', fontFamily: 'Inter', color: '#fff', padding: '52px 60px' }}>
        <div style={{ display: 'flex', flexDirection: 'column', width: 430, paddingRight: 40, justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <div style={{ fontSize: 26, fontWeight: 800, display: 'flex' }}>
              <span>{wordmark.logoPrefix}</span><span style={{ color: collection.market === 'london' ? wordmark.emailColor : BRAND }}>{wordmark.logoSuffix}</span>
            </div>
            <div style={{ fontSize: 64, fontWeight: 800, lineHeight: 1.02, letterSpacing: '-0.03em', marginTop: 40 }}>{collection.title}</div>
            <div style={{ fontSize: 24, fontWeight: 700, color: BRAND, letterSpacing: '0.08em', marginTop: 18 }}>ACCORDING TO THE CRITICS</div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', fontSize: 26, fontWeight: 400, color: '#c9c9d1' }}>
            <span>{tally.listCount} lists · {tally.outletCount} publications</span>
            <span style={{ fontSize: 22, marginTop: 6 }}>Tallied and updated daily</span>
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, justifyContent: 'center', gap: 14 }}>
          {top.map((r, i) => (
            <div key={r.title} style={{ display: 'flex', alignItems: 'center', background: '#1a1a22', borderRadius: 16, padding: '10px 18px', height: 92 }}>
              <div style={{ width: 36, fontSize: 28, fontWeight: 700, color: '#9a9aa6', display: 'flex' }}>{i + 1}</div>
              {thumbs[i]
                // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
                ? <img src={thumbs[i]!} width={72} height={72} style={{ width: 72, height: 72, borderRadius: 10, objectFit: 'cover' }} />
                : <div style={{ width: 72, height: 72, borderRadius: 10, background: '#2a2a33', display: 'flex' }} />}
              <div style={{ display: 'flex', flexDirection: 'column', flex: 1, marginLeft: 18, marginRight: 16 }}>
                <div style={{ fontSize: 28, fontWeight: 700, lineHeight: 1.1, display: 'flex', overflow: 'hidden', maxHeight: 62 }}>{r.title}</div>
                <div style={{ display: 'flex', marginTop: 8, height: 8, width: 300, background: '#2a2a33', borderRadius: 4 }}>
                  <div style={{ display: 'flex', height: 8, width: Math.round(300 * r.points / maxPoints), background: BRAND, borderRadius: 4 }} />
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline' }}>
                <span style={{ fontSize: 40, fontWeight: 800, color: BRAND }}>{fmt(r.points)}</span>
                <span style={{ fontSize: 20, fontWeight: 400, color: '#9a9aa6', marginLeft: 6 }}>pts</span>
              </div>
            </div>
          ))}
        </div>
      </div>
    ),
    { ...size, ...fontOption },
  ));
}
