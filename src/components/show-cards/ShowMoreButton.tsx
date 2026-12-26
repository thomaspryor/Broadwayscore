'use client';

// Full-width "show more" bar used to fold long show-page cards on phones
// (owner, 2026-12-07: "a show more button like the Where to Sit card"). Same
// look as the Where to Sit card's "See all N tips" bar so every folded card
// reads the same way.
export function ShowMoreButton({
  expanded,
  onToggle,
  moreLabel,
  lessLabel = 'Show less',
  className = '',
  testId,
  controlsId,
}: {
  expanded: boolean;
  onToggle: () => void;
  moreLabel: string;
  lessLabel?: string;
  className?: string;
  testId?: string;
  controlsId?: string;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      aria-controls={controlsId}
      data-testid={testId}
      className={`w-full flex items-center justify-center gap-1.5 rounded-lg bg-white/5 hover:bg-white/10 min-h-[44px] py-2.5 text-[13px] font-semibold text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white/40 ${className}`}
    >
      <span>{expanded ? lessLabel : moreLabel}</span>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" className={`text-fg-muted transition-transform motion-reduce:transition-none ${expanded ? 'rotate-180' : ''}`}>
        <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}
