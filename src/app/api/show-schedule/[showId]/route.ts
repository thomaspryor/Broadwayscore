import { getScheduleCurrentMonday, getShowSchedule } from '../../../../lib/data-showtimes';

export async function GET(_request: Request, { params }: { params: Promise<{ showId: string }> }) {
  const { showId } = await params;
  return Response.json({ schedule: getShowSchedule(showId) ?? null, currentMonday: getScheduleCurrentMonday() }, {
    headers: { 'Cache-Control': 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400' },
  });
}
