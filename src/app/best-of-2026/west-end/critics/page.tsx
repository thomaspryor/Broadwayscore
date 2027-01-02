/** /best-of-2026/west-end/critics: one shareable list from Best of 2026 (BRO-10525). */
import { BestOfYear, bestOfMetadata, bestOfCanonical } from '@/components/best-of/BestOfYear';

export const metadata = { ...bestOfMetadata('west-end', 'critics'), alternates: { canonical: bestOfCanonical('west-end', 'critics') } };

export default function Page() {
  return <BestOfYear market="west-end" only="critics" />;
}
