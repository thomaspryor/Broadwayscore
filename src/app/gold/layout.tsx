import type { Metadata } from 'next';

// /gold only forwards to /lists (client redirect): keep it out of search
// results (BRO-9695). It was "index, follow" with the homepage as canonical.
export const metadata: Metadata = { robots: { index: false, follow: true } };

export default function GoldLayout({ children }: { children: React.ReactNode }) {
  return children;
}
