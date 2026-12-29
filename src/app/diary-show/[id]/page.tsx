import { notFound, redirect } from 'next/navigation';
import { Metadata } from 'next';
import { getDiaryShowById, getShowStubById } from '@/lib/diary-show';
import DiaryShowClient from './DiaryShowClient';

// Never prerender — the diary catalog is 32k+ shows and would blow up the
// build. Rendered on demand (dynamicParams) and cached for a day.
export function generateStaticParams() {
  return [];
}
export const dynamicParams = true;
export const revalidate = 86400;

export async function generateMetadata(props: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const params = await props.params;
  const show = getDiaryShowById(params.id) || (await getShowStubById(params.id));
  if (!show) return { title: 'Show Not Found' };
  return {
    // Root layout's title template already appends " | Broadway Scorecard".
    title: show.title,
    description: `${show.title}${show.venue ? ` at ${show.venue}` : ''}. Track your rating on Broadway Scorecard.`,
    // Diary-only pages are low-content and near-duplicate at scale — keep
    // them out of search results.
    robots: { index: false, follow: false },
  };
}

export default async function DiaryShowPage(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  // Fall back to a live-search stub (card 174) not yet promoted into
  // diary-lookup.json by the nightly resolver — a show added minutes ago
  // must still resolve, not 404 until tomorrow.
  const show = getDiaryShowById(params.id) || (await getShowStubById(params.id));
  if (!show) notFound();
  // The same production has a real page: nobody should read "we don't have reviews" here.
  // Temporary, because the page it maps to can change.
  if (show.pageSlug) redirect(`/show/${show.pageSlug}`);
  return <DiaryShowClient show={show} />;
}
