/**
 * Fires board-worker-wake.yml, which records a request: an hourly task sees it and
 * starts a cloud worker instead of waiting for the next 2-hourly firing (BRO-10179). Shared by the owner-decision route (an answered
 * card) and the autonomous-action dispatch route (BRO-8804: the owner tapped
 * "Start a fix session" in a reader-feedback email). Never throws: a failed
 * wake only means the card waits for the next scheduled firing. Returns whether
 * GitHub accepted the dispatch.
 */
export async function wakeBoardWorker(reason: string, caller: string): Promise<boolean> {
  const ghToken = process.env.GH_DISPATCH_TOKEN;
  if (!ghToken || process.env.BOARD_WORKER_WAKE_DISABLED === 'true') return false;
  try {
    const res = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPO || 'thomaspryor/Broadwayscore'}/actions/workflows/board-worker-wake.yml/dispatches`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ghToken}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': `broadwayscorecard-${caller}` },
      body: JSON.stringify({ ref: 'main', inputs: { reason: String(reason || '').slice(0, 20) } }),
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) console.error(`[${caller}] wake dispatch refused`, res.status);
    return res.ok;
  } catch (e) { console.error(`[${caller}] wake failed`, e instanceof Error ? e.message : e); return false; }
}
