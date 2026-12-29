import ShowImage from '@/components/ShowImage';
import PosterPlaceholder from '@/components/show-cards/PosterPlaceholder';
import { getOptimizedImageUrl } from '@/lib/images';

// Decorative: the title in the same link names the show. Reserve the square
// through load failures and let lazy loading skip the hidden desktop image.
export default function CompactTableThumbnail({ sources }: { sources: (string | undefined | null)[] }) {
  return (
    <div className="h-9 w-9 shrink-0 overflow-hidden rounded-md bg-surface-overlay sm:hidden">
      <ShowImage
        sources={sources.map(src => src ? getOptimizedImageUrl(src, 'thumbnail') : null)}
        width={36}
        height={36}
        sizes="36px"
        loading="lazy"
        alt=""
        ariaHidden
        className="w-full h-full object-cover"
        fallback={<PosterPlaceholder />}
      />
    </div>
  );
}
