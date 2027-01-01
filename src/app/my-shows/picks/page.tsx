import type { Metadata } from 'next';
import PicksClient from './PicksClient';

export const metadata: Metadata = {
  title: 'Picked for You',
  description: 'Well-reviewed shows you haven’t seen, ranked by critics and audiences together.',
  robots: { index: false, follow: false },
};

export default function PicksPage() {
  return <PicksClient />;
}
