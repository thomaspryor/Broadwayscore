/** /best-of-2026/off-broadway/overall: one shareable list from Best of 2026 (BRO-9211). */
import { BestOfYear, bestOfMetadata, bestOfCanonical } from '@/components/best-of/BestOfYear';

export const metadata = { ...bestOfMetadata('off-broadway', 'overall'), alternates: { canonical: bestOfCanonical('off-broadway', 'overall') } };

export default function Page() {
  return <BestOfYear market="off-broadway" only="overall" />;
}
