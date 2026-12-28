import React from 'react';

/**
 * "Opened Apr 26, 2026 · 7 months on Broadway", without a stray dot when it wraps.
 *
 * Each part carries the dot BEFORE it, in left padding. The row is pulled left by
 * that same padding inside an overflow-hidden box, so the dot of whichever part
 * starts a line is clipped away and only dots between two parts on one line show
 * (BRO-9795: the date line ended in a dangling "·" on phones). textContent is
 * still "A · B". A part only breaks inside itself when it is wider than the whole
 * line, so a long one is never cut off.
 */
export default function DotSeparatedLine({
  parts,
  className = '',
}: {
  parts: Array<{ text: string; className?: string }>;
  className?: string;
}) {
  return (
    <p className={`overflow-hidden ${className}`} suppressHydrationWarning>
      <span className="flex flex-wrap -ml-2.5">
        {parts.map((part, i) => (
          <span key={i} className="relative pl-2.5">
            {i > 0 && <span className="absolute left-0 w-2.5 text-center whitespace-pre">{' · '}</span>}
            <span className={part.className} suppressHydrationWarning>{part.text}</span>
          </span>
        ))}
      </span>
    </p>
  );
}
