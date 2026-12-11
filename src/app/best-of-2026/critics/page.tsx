/** /best-of-2026/critics: one shareable list from Best of 2026 (BRO-9211). */
import { BestOfYear, bestOfMetadata, bestOfCanonical } from '@/components/best-of/BestOfYear';

export const metadata = { ...bestOfMetadata('broadway', 'critics'), alternates: { canonical: bestOfCanonical('broadway', 'critics') } };

export default function Page() {
  return <BestOfYear market="broadway" only="critics" />;
}
