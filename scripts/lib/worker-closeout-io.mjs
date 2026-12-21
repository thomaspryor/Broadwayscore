// BRO-9640: the transcript read behind worker-closeout.mjs, kept in its own file and loaded lazily (dynamic import) by
// session-fanout-guards.mjs: retro-coverage-stop.mjs pulls ~100 libs, which a hook's load-time import graph must not follow
// (scripts/lib/hook-replay.test.mjs caps the replayed scope).
import fs from 'node:fs';
import { walkTranscript } from './transcript-scan.mjs';
import { stopHookDecision, transcriptHasTool } from './retro-coverage-stop.mjs';

/** { owed, reason, message } from the transcript: is a retro or cost row still not on main? Reuses the Stop gate's own decision. */
export function closeoutOwed(transcriptPath, env = process.env) {
  try {
    if (env.WORKER_CLOSEOUT_DISABLE === '1' || !transcriptPath || !fs.existsSync(transcriptPath)) return { owed: false, reason: 'disabled or no transcript' };
    const hasGetSession = transcriptHasTool(fs.readFileSync(transcriptPath, 'utf8'), 'mcp__claude-code-remote__get_session');
    const d = stopHookDecision({ lastMessage: 'SAFE TO ARCHIVE — closing', events: walkTranscript(transcriptPath), env: { ...env, CLAUDE_CODE_REMOTE: 'true' }, hasGetSession });
    return d.decision === 'block' ? { owed: true, reason: d.reason, message: d.message } : { owed: false, reason: d.reason };
  } catch (e) { return { owed: false, reason: `unreadable: ${e && e.message}` }; }
}
