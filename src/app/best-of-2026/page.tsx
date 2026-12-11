/** /best-of-2026: Broadway Scorecard's Best of 2026, Broadway (BRO-9170). */
import { BestOfYear, bestOfMetadata } from '@/components/best-of/BestOfYear';

export const metadata = bestOfMetadata('broadway');

export default function BestOf2026Page() {
  return <BestOfYear market="broadway" />;
}
