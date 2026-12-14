// Show Takes data module (BRO-9266). Reads data/show-takes.json, a core-data
// file (private repo) written weekly by scripts/generate-show-takes.js. A
// missing file (local checkout without core data) means no lists, never an error.
import fs from 'fs';
import path from 'path';
import { buildAudienceView, buildCriticView, type RawShowTake, type TakeView } from './show-takes-view';

interface ShowTakesFile { shows: Record<string, RawShowTake> }
interface OutletRegistry { outlets?: Record<string, { displayName?: string; tier?: number; aliases?: string[] }> }

let cache: ShowTakesFile | null = null;
let tiers: Map<string, number> | null = null;

function readJson<T>(filePath: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T; } catch { return fallback; }
}

function tierOf(name: string): number {
  if (!tiers) {
    tiers = new Map();
    const reg = readJson<OutletRegistry>(path.join(process.cwd(), 'data', 'outlet-registry.json'), {});
    for (const v of Object.values(reg.outlets || (reg as Record<string, { displayName?: string; tier?: number; aliases?: string[] }>))) {
      if (!v || typeof v !== 'object' || v.tier == null) continue;
      for (const n of [v.displayName, ...(v.aliases || [])]) if (n) tiers.set(n.toLowerCase(), v.tier);
    }
  }
  const k = name.toLowerCase();
  return tiers.get(k) ?? tiers.get(k.replace(/^the /, '')) ?? 9;
}

/** Lists for one show, or nulls. Open shows only (owner, 2026-12-13). */
export function getShowTakes(showId: string, status: string | undefined): { critic: TakeView | null; audience: TakeView | null } {
  if (status !== 'open') return { critic: null, audience: null };
  if (!cache) cache = readJson<ShowTakesFile>(path.join(process.cwd(), 'data', 'show-takes.json'), { shows: {} });
  const raw = cache.shows?.[showId];
  if (!raw) return { critic: null, audience: null };
  return { critic: buildCriticView(raw.critic, tierOf), audience: buildAudienceView(raw.audience) };
}
