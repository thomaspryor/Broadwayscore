/** Reads and writes user_own_shows with the reader's own session (BRO-10232). */
import { supabaseRestInsert, supabaseRestSelect, supabaseRestUpdate } from './supabase-rest';
import { cleanOwnShow, findSameOwnShow, isOwnShowId, type OwnShow } from './own-shows';

const COLUMNS = 'id,title,venue,city';

function unwrap<T>(r: { data: T | null; error: { message: string } | null }): T | null {
  if (r.error) throw new Error(r.error.message);
  return r.data;
}

export async function fetchOwnShows(userId: string): Promise<OwnShow[]> {
  return unwrap(await supabaseRestSelect<OwnShow>('user_own_shows', `select=${COLUMNS}&user_id=eq.${encodeURIComponent(userId)}&order=created_at.asc`)) ?? [];
}

/** Null when there is no such show for this reader. Throws when it could not be looked up. */
export async function fetchOwnShow(id: string): Promise<OwnShow | null> {
  if (!isOwnShowId(id)) return null;
  return unwrap(await supabaseRestSelect<OwnShow>('user_own_shows', `select=${COLUMNS}&id=eq.${id}`))?.[0] ?? null;
}

/** Saves the show, or hands back the same one added before. Throws on failure. */
export async function createOwnShow(userId: string, raw: Parameters<typeof cleanOwnShow>[0]): Promise<OwnShow> {
  const fields = cleanOwnShow(raw);
  if (!fields) throw new Error('A show needs a name.');
  const same = findSameOwnShow(await fetchOwnShows(userId), fields);
  if (same) return same;
  const show: OwnShow = { id: `own-${crypto.randomUUID()}`, ...fields };
  unwrap(await supabaseRestInsert('user_own_shows', { ...show, user_id: userId }, { returning: 'minimal' }));
  return show;
}

export async function updateOwnShow(id: string, raw: Parameters<typeof cleanOwnShow>[0]): Promise<OwnShow> {
  const fields = cleanOwnShow(raw);
  if (!fields || !isOwnShowId(id)) throw new Error('A show needs a name.');
  // Returning the row needs SELECT on user_id too, which its owner has.
  if (!unwrap(await supabaseRestUpdate('user_own_shows', `id=eq.${id}`, { ...fields }))) throw new Error('This show no longer exists.');
  return { id, ...fields };
}
