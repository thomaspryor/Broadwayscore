'use client';

import { useSyncExternalStore, type ComponentProps } from 'react';
import Link from 'next/link';

const subscribe = (onChange: () => void) => {
  if (document.readyState === 'complete') return () => {};
  window.addEventListener('load', onChange);
  return () => window.removeEventListener('load', onChange);
};
const pageLoaded = () => document.readyState === 'complete';
const onServer = () => false;

/**
 * A next/link that waits for this page to finish loading before it fetches the
 * page it points to. A plain Link in the first screen starts straight after
 * hydration, so on a slow phone the next page's posters and code compete with
 * the ones the visitor is waiting for (over a second on the homepage and on
 * show pages, BRO-9800). Later page changes in the same visit prefetch as usual.
 */
export default function LateLink({ prefetch, ...props }: ComponentProps<typeof Link>) {
  const loaded = useSyncExternalStore(subscribe, pageLoaded, onServer);
  return <Link {...props} prefetch={loaded ? prefetch : false} />;
}
