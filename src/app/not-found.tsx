import Link from 'next/link';
import { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Page Not Found',
  description: 'The page you are looking for does not exist.',
  robots: { index: false, follow: false },
  // The root layout sets canonical to the homepage; a 404 must not claim it.
  alternates: { canonical: null },
};

export default function NotFound() {
  return (
    <div className="min-h-[60vh] flex flex-col items-center justify-center px-4 text-center">
      <h1 className="text-6xl font-bold text-amber-500 mb-4">404</h1>
      <h2 className="text-2xl font-semibold text-white mb-4">Page Not Found</h2>
      <p className="text-gray-400 mb-8 max-w-md">
        The show you&apos;re looking for might have closed, or the page may have moved.
      </p>
      <div className="flex gap-4">
        <Link
          href="/"
          className="inline-flex items-center px-6 py-3 bg-cta text-white text-shadow-cta font-semibold rounded-lg hover:bg-cta-hover transition-colors"
        >
          View All Shows
        </Link>
        <Link
          href="/methodology"
          className="inline-flex items-center px-6 py-3 border border-white/20 text-gray-300 font-semibold rounded-lg hover:border-white/30 hover:text-white transition-colors"
        >
          How It Works
        </Link>
      </div>
    </div>
  );
}
