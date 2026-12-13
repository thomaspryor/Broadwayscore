/** /best-of-2026/audiences: one shareable list from Best of 2026 (BRO-9211). */
import { BestOfYear, bestOfMetadata, bestOfCanonical } from '@/components/best-of/BestOfYear';

export const metadata = { ...bestOfMetadata('broadway', 'audiences'), alternates: { canonical: bestOfCanonical('broadway', 'audiences') } };

export default function Page() {
  return <BestOfYear market="broadway" only="audiences" />;
}
