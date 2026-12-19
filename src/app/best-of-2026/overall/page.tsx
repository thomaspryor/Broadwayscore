/** /best-of-2026/overall: one shareable list from Best of 2026 (BRO-9211). */
import { BestOfYear, bestOfMetadata, bestOfCanonical } from '@/components/best-of/BestOfYear';

export const metadata = { ...bestOfMetadata('broadway', 'overall'), alternates: { canonical: bestOfCanonical('broadway', 'overall') } };

export default function Page() {
  return <BestOfYear market="broadway" only="overall" />;
}
