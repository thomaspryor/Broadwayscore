/**
 * The one placeholder for a show poster or thumbnail that has no image (or whose
 * image failed to load). Says "Image coming soon" in words, like TodayTix, instead
 * of an icon (owner, Dec 2026, BRO-9175).
 *
 * Fills its box (w-full h-full). The text scales with the box through a CSS
 * container query (`.poster-placeholder` in globals.css) and is hidden in boxes
 * too small to hold it at the 12px text floor, leaving a plain surface tile.
 *
 * Use it for every `<ShowImage fallback=...>` and every "no poster" else-branch.
 * Guard: tests/unit/poster-placeholder.test.mjs.
 *
 * - `className`: background (and positioning) for the tile, e.g. `bg-surface-overlay`.
 *   Defaults to transparent so the poster box's own background shows.
 * - `title`: the show's name, printed under the words when the card prints no
 *   name of its own. Without it the whole tile is hidden from screen readers
 *   (the image alt or the card text already names the show).
 * - `noImageComing`: a show the reader added by hand (BRO-10232) will never get
 *   an image, so the words are left out and only the title prints.
 */
export default function PosterPlaceholder({ className = '', title, noImageComing = false }: { className?: string; title?: string; noImageComing?: boolean }) {
  return (
    <div className={`poster-placeholder w-full h-full ${className}`} aria-hidden={title ? undefined : true}>
      {!noImageComing && <span className="poster-placeholder-text font-semibold text-fg-muted" aria-hidden="true">Image coming soon</span>}
      {title && <span className="poster-placeholder-title font-semibold text-gray-300 break-words line-clamp-3">{title}</span>}
    </div>
  );
}
