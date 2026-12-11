/** /best-of-2026/off-broadway: Broadway Scorecard's Best of 2026, Off-Broadway (BRO-9170). */
import { BestOfYear, bestOfMetadata, bestOfCanonical } from '@/components/best-of/BestOfYear';

export const metadata = { ...bestOfMetadata('off-broadway'), alternates: { canonical: bestOfCanonical('off-broadway') } };

export default function BestOf2026OffBroadwayPage() {
  return <BestOfYear market="off-broadway" />;
}
