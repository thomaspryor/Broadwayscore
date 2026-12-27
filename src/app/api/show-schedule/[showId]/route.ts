import { getScheduleCurrentMonday, getShowSchedule } from '../../../../lib/data-showtimes';

// Every show id is lowercase letters, digits and hyphens (longest today: 128).
const SHOW_ID_RE = /^[a-z0-9][a-z0-9-]{0,199}$/;

/** One show's weekly schedule, so the browser never downloads all of them (BRO-9241). */
export async function GET(_request: Request, { params }: { params: Promise<{ showId: string }> }) {
  const { showId } = await params;
  if (!SHOW_ID_RE.test(showId)) {
    return Response.json({ error: 'Invalid show id' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  return Response.json({ schedule: getShowSchedule(showId) ?? null, currentMonday: getScheduleCurrentMonday() }, {
    headers: { 'Cache-Control': 'public, max-age=0, s-maxage=300, stale-while-revalidate=600' },
  });
}
