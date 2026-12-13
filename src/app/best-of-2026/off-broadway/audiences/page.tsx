/** /best-of-2026/off-broadway/audiences: one shareable list from Best of 2026 (BRO-9211). */
import { BestOfYear, bestOfMetadata, bestOfCanonical } from '@/components/best-of/BestOfYear';

export const metadata = { ...bestOfMetadata('off-broadway', 'audiences'), alternates: { canonical: bestOfCanonical('off-broadway', 'audiences') } };

export default function Page() {
  return <BestOfYear market="off-broadway" only="audiences" />;
}
