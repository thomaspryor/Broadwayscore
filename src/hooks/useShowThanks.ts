import { useEffect, useRef } from 'react';

/** Brings a form's thank-you on screen: it replaces a long form, so on a phone it would sit above the view. */
export function useShowThanks(done: boolean) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!done) return;
    ref.current?.scrollIntoView({ block: 'center' });
    ref.current?.focus({ preventScroll: true });
  }, [done]);
  return ref;
}
