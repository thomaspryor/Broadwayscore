import type { Metadata } from 'next';

// Sign-in callback pages: never in search results (BRO-9695). They were
// "index, follow" with the homepage as canonical.
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return children;
}
