/**
 * What "Picked for you" remembers on this device (BRO-10298): the shows tapped
 * as loved before there are any ratings, the ones marked "Not for me", and
 * whether the home page row showed last time (so its space is held before it
 * loads). A tap is not a star rating, so it never goes into the diary.
 */
export const PICKS_KEY = 'bsc_picks';
export const PICKS_ROW_KEY = 'bsc_picks_row';
export const PICKS_SLOT_ID = 'picks-row-slot';
/** Runs as the home page is read, before it paints: holds the row's space when it showed last time, so nothing jumps. */
export const PICKS_SLOT_SCRIPT = `try{if(localStorage.getItem('${PICKS_ROW_KEY}'))document.getElementById('${PICKS_SLOT_ID}').style.minHeight='300px'}catch(e){}`;
/** The same as PICKS_SLOT_SCRIPT, for a visitor who moves to the home page from another page. */
export function holdPicksRow(): void {
  try {
    const slot = document.getElementById(PICKS_SLOT_ID);
    if (slot && localStorage.getItem(PICKS_ROW_KEY)) slot.style.minHeight = '300px';
  } catch { /* nothing held */ }
}
const SYNC = 'bsc-picks-sync';
const MAX = 300;

export interface PicksDevice {
  loved: string[];
  dismissed: string[];
}

export const NO_PICKS_DEVICE: PicksDevice = { loved: [], dismissed: [] };
let memory: PicksDevice | null = null;

const ids = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && !!x))].slice(-MAX) : []);

/** Whatever is in storage; anything malformed counts as empty. */
export function parsePicksDevice(raw: string | null): PicksDevice {
  try {
    const v = JSON.parse(raw ?? 'null') as Partial<PicksDevice> | null;
    return { loved: ids(v?.loved), dismissed: ids(v?.dismissed) };
  } catch {
    return NO_PICKS_DEVICE;
  }
}

/** Adds or removes one id in one of the lists. */
export function togglePick(state: PicksDevice, list: keyof PicksDevice, id: string, on: boolean): PicksDevice {
  const rest = state[list].filter((x) => x !== id);
  return { ...state, [list]: (on ? [...rest, id] : rest).slice(-MAX) };
}

export function readPicksDevice(): PicksDevice {
  if (memory) return memory;
  try {
    return parsePicksDevice(localStorage.getItem(PICKS_KEY));
  } catch {
    return NO_PICKS_DEVICE;
  }
}

export function setPick(list: keyof PicksDevice, id: string, on: boolean): void {
  const next = togglePick(readPicksDevice(), list, id, on);
  try {
    localStorage.setItem(PICKS_KEY, JSON.stringify(next));
    memory = null;
  } catch {
    memory = next; // private mode or full storage: keep it for this page
  }
  document.dispatchEvent(new CustomEvent(SYNC));
}

export function rememberPicksRow(shown: boolean): void {
  try {
    if (shown) localStorage.setItem(PICKS_ROW_KEY, '1');
    else localStorage.removeItem(PICKS_ROW_KEY);
  } catch { /* the row still works, its space is just not held */ }
}

export function onPicksDeviceChange(fn: () => void): () => void {
  const other = (e: StorageEvent) => { if (e.key === null || e.key === PICKS_KEY) fn(); };
  document.addEventListener(SYNC, fn);
  window.addEventListener('storage', other);
  return () => { document.removeEventListener(SYNC, fn); window.removeEventListener('storage', other); };
}
