import type { Metadata } from 'next';
import SubmitShowForm from '@/components/SubmitShowForm';

const BASE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://broadwayscorecard.com';
const TITLE = 'Submit a Show';
const DESCRIPTION = "Can't find a show on Broadway Scorecard? Tell us about it. We check every show before adding it.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: `${BASE_URL}/submit-show` },
  openGraph: {
    title: `${TITLE} | Broadway Scorecard`,
    description: DESCRIPTION,
    url: `${BASE_URL}/submit-show`,
    images: [{ url: `${BASE_URL}/og/home.png`, width: 1200, height: 630 }],
  },
  twitter: { card: 'summary', title: `${TITLE} | Broadway Scorecard`, description: DESCRIPTION },
};

export default function SubmitShowPage() {
  return (
    <div className="max-w-xl mx-auto px-4 sm:px-6 py-8 sm:py-12">
      <h1 className="text-3xl sm:text-4xl font-extrabold text-white mb-3">Submit a show</h1>
      <p className="text-gray-400 mb-6">
        Can&apos;t find a show, a tour or a regional run? Tell us about it. We check every show before adding it.
      </p>
      <div className="card p-5 sm:p-8">
        <SubmitShowForm />
      </div>
    </div>
  );
}
