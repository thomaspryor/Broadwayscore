import type { Metadata } from 'next';
import TripClient from './TripClient';

export const metadata: Metadata = {
  title: 'Plan a Trip',
  description: 'Pick your dates and see which of your To See shows play each day, best reviewed first.',
  robots: { index: false, follow: false },
};

export default function TripPage() {
  return <TripClient />;
}
