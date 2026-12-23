import type { Metadata } from 'next';
import Link from 'next/link';
import AppStoreBadge from '@/components/AppStoreBadge';
import { APP_STORE_URL } from '@/config/app-store';
import { BASE_URL } from '@/lib/seo';
import { jsonLdHtml } from '@/lib/json-ld';

const TITLE = 'Broadway Scorecard for iPhone';
const DESCRIPTION = 'Log every show you see, rate it, plan what is next, and check the critic score before you buy tickets. Free on the App Store for iPhone.';

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: `${BASE_URL}/app` },
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    url: `${BASE_URL}/app`,
    images: [{ url: `${BASE_URL}/og/home.png`, width: 1200, height: 630 }],
  },
  twitter: { card: 'summary_large_image', title: TITLE, description: DESCRIPTION, images: [`${BASE_URL}/og/home.png`] },
};

const FEATURES = [
  { title: 'Log every show', body: 'Rate from half a star to five, add a note and photos. Your diary keeps everything by year.' },
  { title: 'Plan what is next', body: 'Save shows to a watchlist with the date you are going. The app reminds you to rate it that night.' },
  { title: 'Check before you buy', body: 'Critic score from published reviews, audience ratings, closing dates and a Lottery & Rush guide.' },
];

const SHOTS = [
  { src: '/images/app/diary.jpg', alt: 'The diary screen listing logged shows by year' },
  { src: '/images/app/show.jpg', alt: 'A show page with critic score and reviews' },
  { src: '/images/app/rate.jpg', alt: 'Rating a show from half a star to five' },
];

export default function AppPage() {
  const appSchema = {
    '@context': 'https://schema.org',
    '@type': 'MobileApplication',
    name: 'Broadway Scorecard',
    operatingSystem: 'iOS',
    applicationCategory: 'EntertainmentApplication',
    url: APP_STORE_URL,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  };

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-8 sm:py-12">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(appSchema) }} />
      <div className="text-center mb-8">
        <h1 className="text-3xl sm:text-5xl font-extrabold text-white mb-3">Broadway Scorecard for iPhone</h1>
        <p className="text-gray-300 text-lg max-w-xl mx-auto">
          Your theater diary, plus every show&apos;s critic score, in your pocket. Free on the App Store.
        </p>
        <div className="mt-5 flex flex-col items-center gap-4 sm:flex-row sm:justify-center sm:gap-8">
          <AppStoreBadge placement="app_page_badge" height={52} />
          {/* Desktop only: a phone reader taps the badge instead. */}
          <div className="hidden md:flex items-center gap-3 text-left">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/images/app/app-store-qr.svg" alt="QR code that opens Broadway Scorecard in the App Store" width={104} height={104} className="rounded-lg bg-white" />
            <p className="text-sm text-gray-400 max-w-[11rem]">On a computer? Scan with your iPhone camera.</p>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-3 sm:gap-6 max-w-2xl mx-auto mb-10">
        {SHOTS.map(s => (
          // eslint-disable-next-line @next/next/no-img-element
          <img key={s.src} src={s.src} alt={s.alt} width={442} height={960} loading="lazy" className="w-full h-auto rounded-xl border border-white/10" />
        ))}
      </div>

      <div className="grid gap-4 sm:grid-cols-3 mb-8">
        {FEATURES.map(f => (
          <div key={f.title} className="card p-5">
            <h2 className="text-white font-bold mb-1">{f.title}</h2>
            <p className="text-gray-400 text-sm leading-relaxed">{f.body}</p>
          </div>
        ))}
      </div>

      <div className="mb-6 flex justify-center">
        <AppStoreBadge placement="app_page_badge_bottom" height={52} />
      </div>

      <p className="text-center text-sm text-fg-muted">
        iPhone only for now. The website works on any device.{' '}
        <Link href="/" className="text-brand hover:text-brand-hover underline underline-offset-2">Back to the scorecard</Link>
      </p>
    </div>
  );
}
