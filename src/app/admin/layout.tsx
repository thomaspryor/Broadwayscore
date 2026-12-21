import type { Metadata } from 'next';

// Admin tools: never in search results, even for a signed-in admin who gets a
// 200 page (BRO-9695; several pages only had a conditional notFound()).
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return children;
}
