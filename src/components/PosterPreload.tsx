import { getOptimizedImageUrl } from '@/lib/images';
import { getServerImageSrcSet } from '@/lib/show-image-srcset.server';

type ShowImages = { poster?: string | null; thumbnail?: string | null; hero?: string | null } | null | undefined;

/**
 * Early downloads for the first posters of a server-rendered shelf. srcset and
 * sizes match the <img> in FeaturedRowServer, so the browser preloads the file
 * it will use. A plain href here makes phones fetch the full-size original as
 * well, and pages that prefetch this one fetch it too (BRO-9800). Keep image
 * preloads in this file (guarded in tests/unit/perf-lazy-loading.test.ts).
 */
export default function PosterPreload({ shows }: { shows: { images?: ShowImages }[] }) {
  return shows.map(({ images }, i) => {
    const img = images?.poster || images?.thumbnail || images?.hero;
    if (!img) return null;
    const href = getOptimizedImageUrl(img, 'card');
    const srcSet = getServerImageSrcSet(href);
    return (
      <link key={`preload-${i}`} rel="preload" as="image" href={href} fetchPriority={i === 0 ? 'high' : undefined}
        {...(srcSet ? { imageSrcSet: srcSet, imageSizes: '(min-width: 640px) 128px, 112px' } : {})} />
    );
  });
}
