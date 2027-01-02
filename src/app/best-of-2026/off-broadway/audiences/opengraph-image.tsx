import { renderBestOfOgImage, OG_SIZE } from '@/components/best-of/bestOfOgImage';

export const alt = "Broadway Scorecard's Best of 2026, Off-Broadway audiences Top 5";
export const size = OG_SIZE;
export const contentType = 'image/jpeg';

export default function OGImage() {
  return renderBestOfOgImage('off-broadway', 'audiences');
}
