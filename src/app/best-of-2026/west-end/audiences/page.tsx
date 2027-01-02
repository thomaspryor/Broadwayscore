/** /best-of-2026/west-end/audiences: one shareable list from Best of 2026 (BRO-10525). */
import { BestOfYear, bestOfMetadata, bestOfCanonical } from '@/components/best-of/BestOfYear';

export const metadata = { ...bestOfMetadata('west-end', 'audiences'), alternates: { canonical: bestOfCanonical('west-end', 'audiences') } };

export default function Page() {
  return <BestOfYear market="west-end" only="audiences" />;
}
