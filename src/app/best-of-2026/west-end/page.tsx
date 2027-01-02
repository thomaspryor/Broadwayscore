/** /best-of-2026/west-end: West End Scorecard's Best of 2026 (BRO-10525). */
import { BestOfYear, bestOfMetadata, bestOfCanonical } from '@/components/best-of/BestOfYear';

export const metadata = { ...bestOfMetadata('west-end'), alternates: { canonical: bestOfCanonical('west-end') } };

export default function BestOf2026WestEndPage() {
  return <BestOfYear market="west-end" />;
}
