import { renderBestOfOgImage, OG_SIZE } from '@/components/best-of/bestOfOgImage';

export const alt = "West End Scorecard's Best of 2026, West End audiences Top 5";
export const size = OG_SIZE;
export const contentType = 'image/jpeg';

export default function OGImage() {
  return renderBestOfOgImage('west-end', 'audiences');
}
