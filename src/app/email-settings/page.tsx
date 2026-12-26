import type { Metadata } from 'next';
import { Suspense } from 'react';
import EmailSettingsClient from './EmailSettingsClient';

const BASE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://broadwayscorecard.com';

export const metadata: Metadata = {
  title: 'Email settings',
  description: 'Choose which Broadway Scorecard emails you get.',
  alternates: { canonical: `${BASE_URL}/email-settings` },
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default function EmailSettingsPage() {
  return (
    <div className="max-w-xl mx-auto px-4 py-10 sm:py-16">
      <Suspense fallback={<div className="text-center text-fg-muted">Loading...</div>}>
        <EmailSettingsClient />
      </Suspense>
    </div>
  );
}
