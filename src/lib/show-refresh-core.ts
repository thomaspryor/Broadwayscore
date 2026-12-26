// BRO-8056 phase 2: the show-refresh reader's decision, with every input
// injected (no Next, no fetch, no fs), so tests drive it with fake reads.
// src/lib/show-refresh.ts wires the real store, manifest and cache.
//
// The one rule: any doubt => the build's data. A store error never throws and
// never 5xx's a page; it renders the build with marker 'base-error' (plan R7),
// which the publisher's verify treats as "not applied yet" and re-queues.

/** Render used the build's data on purpose (flag off, killed, not listed, held, unchanged). */
export const REV_BASE = 'base';
/** Render fell back to the build because the store or the slice could not be trusted. */
export const REV_BASE_ERROR = 'base-error';

/** Cache tag on every store read; revalidateTag(SHOW_REFRESH_TAG) drops them all. */
export const SHOW_REFRESH_TAG = 'show-refresh';
/** Cache tag on the kill / home pointer reads only; every revalidate call drops it. */
export const SHOW_REFRESH_POINTER_TAG = 'show-refresh-pointer';

/** Page marker: `<meta name="show-refresh-rev" content="<rev>">` (plan row 10). */
export const SHOW_REFRESH_REV_META = 'show-refresh-rev';
/** reviews.json marker header, same value as the page marker. */
export const SHOW_REFRESH_REV_HEADER = 'x-show-refresh-hash';

/** True when a render used a published slice (its rev is a slice hash), not the build's data. */
export function isRefreshedRev(rev: string | null | undefined): boolean {
  return typeof rev === 'string' && /^[0-9a-f]{16}$/.test(rev);
}

/**
 * The reader's on switch: SHOW_REFRESH_READER=on, and never during `next build`
 * (spike S0: builds make zero store requests and render the build's data).
 */
export function showRefreshEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NEXT_PHASE === 'phase-production-build') return false;
  return env.SHOW_REFRESH_READER === 'on';
}

/**
 * The flag as set for this deployment, build phase included. A page prerendered
 * by a flag-on build renders the build's data ('base') but must still tell the
 * browser so, or reviews.json regenerated from a slice would be accepted
 * unchecked (BRO-8170 gap 3). Flag off: false, so nothing changes.
 */
export function showRefreshConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SHOW_REFRESH_READER === 'on';
}

/** Result of one store read, as scripts/lib/show-refresh/store.js readJsonObject returns it. */
export type StoreRead =
  | { state: 'ok'; value: unknown }
  | { state: 'missing' }
  | { state: 'error'; error: string };

export interface ManifestShow { slug: string; hash: string; held: boolean; imagesSig: string }
export interface RefreshManifest {
  schema: number;
  sliceVersion: number;
  manifestId: string;
  buildInstant: number;
  shows: Record<string, ManifestShow>;
}

/** A published slice (scripts/lib/show-refresh/slice.js sliceFor). Only the fields the reader checks are typed. */
export interface PublishedSlice {
  sliceVersion: number;
  showId: string;
  row: { id: string; slug: string; [k: string]: unknown };
  reviews: unknown[];
  blogReviews: unknown[];
  audience: unknown[];
  buzz: unknown[];
  consensus: unknown;
  audienceBuzz: unknown;
  coverage: { cov: unknown; scorePublicSince: unknown; acked: boolean };
}

export interface RefreshDeps {
  enabled: boolean;
  manifest: RefreshManifest | null;
  readKill(): Promise<StoreRead>;
  readHome(): Promise<StoreRead>;
  readSlice(id: string, hash: string): Promise<StoreRead>;
  /** 16-hex content hash of a slice (slice.js sliceHash). */
  sliceHash(slice: unknown): string;
  /**
   * One budget, in ms, for ALL store reads of this decision (kill, home, slice
   * together), counted from the call. A read still pending when it runs out
   * becomes an error, so the render falls back to the build ('base-error').
   * Unset = no shared deadline (each read keeps only its own client timeout).
   */
  deadlineMs?: number;
  /** Clock for deadlineMs (tests). Default Date.now. */
  now?(): number;
}

export const READ_DEADLINE_ERROR = 'store read deadline exceeded';

/**
 * `read()` raced against an absolute deadline. Never rejects: a throw or the
 * deadline both resolve to a StoreRead error, and the timer is always cleared.
 */
export async function readWithDeadline(
  read: () => Promise<StoreRead>, deadline: number | null, now: () => number = Date.now,
): Promise<StoreRead> {
  const asErr = (e: unknown): StoreRead => ({ state: 'error', error: e instanceof Error ? e.message : String(e) });
  if (deadline == null) {
    try { return await read(); } catch (e) { return asErr(e); }
  }
  const remaining = deadline - now();
  if (!(remaining > 0)) return { state: 'error', error: READ_DEADLINE_ERROR };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<StoreRead>(resolve => {
    timer = setTimeout(() => resolve({ state: 'error', error: READ_DEADLINE_ERROR }), remaining);
  });
  try {
    // Promise.resolve().then: a read() that throws synchronously still resolves to an error.
    return await Promise.race([Promise.resolve().then(read).catch(asErr), expired]);
  } finally {
    clearTimeout(timer);
  }
}

export type RefreshDecision =
  | { rev: typeof REV_BASE | typeof REV_BASE_ERROR; reason: string; showId: string | null }
  | { rev: string; reason: 'published'; showId: string; slice: PublishedSlice };

const base = (reason: string, showId: string | null = null): RefreshDecision => ({ rev: REV_BASE, reason, showId });
const baseError = (reason: string, showId: string | null = null): RefreshDecision => ({ rev: REV_BASE_ERROR, reason, showId });

/** slug -> id over the manifest's prerendered shows (built once per manifest). */
const slugIndex = new WeakMap<RefreshManifest, Map<string, string>>();
export function manifestIdForSlug(manifest: RefreshManifest, slug: string): string | null {
  let m = slugIndex.get(manifest);
  if (!m) {
    m = new Map();
    for (const [id, s] of Object.entries(manifest.shows)) if (isRecord(s) && typeof s.slug === 'string') m.set(s.slug, id);
    slugIndex.set(manifest, m);
  }
  return m.get(slug) ?? null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A kill state the reader can act on; anything but a valid row reads as killed (store.js effectiveKill). */
function killedBy(read: StoreRead): { killed: boolean; error: boolean } {
  if (read.state !== 'ok' || !isRecord(read.value) || typeof read.value.killed !== 'boolean') {
    return { killed: true, error: read.state !== 'missing' };
  }
  return { killed: read.value.killed, error: false };
}

/**
 * Which data one render of /show/<slug> uses. Never throws: a dependency that
 * throws is caught and becomes 'base-error'.
 */
export async function decideShowRefresh(slug: string, deps: RefreshDeps): Promise<RefreshDecision> {
  if (!deps.enabled) return base('flag off');
  const manifest = deps.manifest;
  if (!manifest || !isRecord(manifest.shows) || typeof manifest.manifestId !== 'string') return base('no usable build manifest');
  let id: string | null = null;
  const now = deps.now ?? Date.now;
  const deadline = Number.isFinite(deps.deadlineMs) ? now() + (deps.deadlineMs as number) : null;
  const timed = (read: () => Promise<StoreRead>) => readWithDeadline(read, deadline, now);
  try {
    id = manifestIdForSlug(manifest, slug);
    if (!id) return base('not prerendered by this build');
    const built = manifest.shows[id];
    if (!isRecord(built) || typeof built.hash !== 'string') return baseError('build manifest entry malformed', id);
    if (built.held) return base('held at build', id);
    const kill = killedBy(await timed(() => deps.readKill()));
    if (kill.killed) return kill.error ? baseError('kill state unreadable', id) : base('killed', id);

    const home = await timed(() => deps.readHome());
    if (home.state === 'error') return baseError(`home unreadable: ${home.error}`, id);
    if (home.state === 'missing') return base('no published index', id);
    if (!isRecord(home.value) || typeof home.value.manifestId !== 'string') return baseError('published index malformed', id);
    if (home.value.manifestId !== manifest.manifestId) return base('index belongs to another build', id);
    const shows = home.value.shows;
    if (!isRecord(shows)) return baseError('published index malformed', id);
    const entry = shows[id];
    if (entry === undefined) return base('not in published index', id);
    if (!isRecord(entry) || typeof entry.hash !== 'string') return baseError('published index entry malformed', id);
    if (entry.hash === built.hash) return base('published hash equals build', id);
    if (!/^[0-9a-f]{16}$/.test(entry.hash)) return baseError('published hash malformed', id);

    const obj = await timed(() => deps.readSlice(id as string, entry.hash as string));
    const checked = checkSlice(obj, { id, slug, hash: entry.hash, manifest, sliceHash: deps.sliceHash });
    if (!checked.ok) return checked.error ? baseError(checked.reason, id) : base(checked.reason, id);
    return { rev: entry.hash, reason: 'published', showId: id, slice: checked.slice };
  } catch (e) {
    return baseError(`reader error: ${e instanceof Error ? e.message : String(e)}`, id);
  }
}

type SliceCheck = { ok: true; slice: PublishedSlice } | { ok: false; error: boolean; reason: string };

/** Validates one slice read against its index entry and the build (shared by the show and list readers). */
function checkSlice(
  obj: StoreRead,
  want: { id: string; slug: string; hash: string; manifest: RefreshManifest; sliceHash(slice: unknown): string },
): SliceCheck {
  const err = (reason: string): SliceCheck => ({ ok: false, error: true, reason });
  if (obj.state !== 'ok') return err(`slice ${obj.state === 'error' ? `unreadable: ${obj.error}` : 'missing'}`);
  const slice = obj.value;
  if (!isRecord(slice) || !isRecord(slice.row) || !isRecord(slice.coverage)) return err('slice malformed');
  if (slice.sliceVersion !== want.manifest.sliceVersion) return { ok: false, error: false, reason: 'slice version differs from build' };
  if (slice.showId !== want.id || slice.row.id !== want.id) return err('slice is for another show');
  if (slice.row.slug !== want.slug) return err('slice slug differs');
  if (want.sliceHash(slice) !== want.hash) return err('slice hash mismatch');
  return { ok: true, slice: slice as unknown as PublishedSlice };
}

/**
 * What a list page (homepage, rankings, browse) overlays on the build's shows.
 * 'build': render the build's data on purpose (flag off, killed, no index,
 * index of another build). 'overlay': the published slices whose hash differs
 * from the build, keyed by show id (may be empty). 'degraded': a read failed,
 * timed out or was malformed; the caller must not cache a render from it
 * (a list page throws so ISR keeps its last good copy).
 */
export type ListOverlayDecision =
  | { kind: 'build'; reason: string }
  | { kind: 'overlay'; slices: Map<string, { hash: string; slice: PublishedSlice }> }
  | { kind: 'degraded'; reason: string };

/** At most this many slices are fetched at once by one list decision. */
export const LIST_SLICE_CONCURRENCY = 8;

/**
 * One decision for a whole list page: kill and home are read once, and every
 * read (pointers and changed slices) shares ONE deadline counted from the
 * call. Never throws.
 */
/**
 * `only`: the ids the list page can show. Other changed shows are not read, so
 * a slow or bad slice for a show the page never lists cannot hold it back.
 */
export async function decideListOverlay(deps: RefreshDeps, only?: ReadonlySet<string>): Promise<ListOverlayDecision> {
  if (!deps.enabled) return { kind: 'build', reason: 'flag off' };
  const manifest = deps.manifest;
  if (!manifest || !isRecord(manifest.shows) || typeof manifest.manifestId !== 'string') return { kind: 'build', reason: 'no usable build manifest' };
  const now = deps.now ?? Date.now;
  const deadline = Number.isFinite(deps.deadlineMs) ? now() + (deps.deadlineMs as number) : null;
  const timed = (read: () => Promise<StoreRead>) => readWithDeadline(read, deadline, now);
  const degraded = (reason: string): ListOverlayDecision => ({ kind: 'degraded', reason });
  try {
    const kill = killedBy(await timed(() => deps.readKill()));
    if (kill.killed) return kill.error ? degraded('kill state unreadable') : { kind: 'build', reason: 'killed' };
    const home = await timed(() => deps.readHome());
    if (home.state === 'error') return degraded(`home unreadable: ${home.error}`);
    if (home.state === 'missing') return { kind: 'build', reason: 'no published index' };
    if (!isRecord(home.value) || typeof home.value.manifestId !== 'string') return degraded('published index malformed');
    if (home.value.manifestId !== manifest.manifestId) return { kind: 'build', reason: 'index belongs to another build' };
    const shows = home.value.shows;
    if (!isRecord(shows)) return degraded('published index malformed');

    const todo: Array<{ id: string; slug: string; hash: string }> = [];
    for (const [id, entry] of Object.entries(shows)) {
      if (only && !only.has(id)) continue;
      const built = manifest.shows[id];
      // Not prerendered by this build, or held: the show page renders the build too.
      if (!isRecord(built) || typeof built.hash !== 'string' || typeof built.slug !== 'string' || built.held) continue;
      if (!isRecord(entry) || typeof entry.hash !== 'string') return degraded(`published index entry malformed: ${id}`);
      if (entry.hash === built.hash) continue;
      if (!/^[0-9a-f]{16}$/.test(entry.hash)) return degraded(`published hash malformed: ${id}`);
      todo.push({ id, slug: built.slug, hash: entry.hash });
    }

    const slices = new Map<string, { hash: string; slice: PublishedSlice }>();
    let failure: string | null = null;
    let next = 0;
    const worker = async () => {
      while (failure === null && next < todo.length) {
        const t = todo[next++];
        const checked = checkSlice(await timed(() => deps.readSlice(t.id, t.hash)), { ...t, manifest, sliceHash: deps.sliceHash });
        if (checked.ok) slices.set(t.id, { hash: t.hash, slice: checked.slice });
        else if (checked.error) failure = `${t.id}: ${checked.reason}`;
      }
    };
    await Promise.all(Array.from({ length: Math.min(LIST_SLICE_CONCURRENCY, todo.length) }, worker));
    if (failure !== null) return degraded(failure);
    return { kind: 'overlay', slices };
  } catch (e) {
    return degraded(`reader error: ${e instanceof Error ? e.message : String(e)}`);
  }
}
