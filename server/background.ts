// Background jobs a session started and has not heard back from (bg_tasks,
// filled by transcript.ts): a Bash run_in_background, a Monitor, a background
// subagent. While one is open after the turn ends, the session is waiting on
// that job, not on the owner: no "your turn" dot and no "finished" push.
import { db } from "./db";

const bgOpenStmt = db.prepare(`SELECT COUNT(*) n, MAX(label) label FROM bg_tasks WHERE session_id = ? AND done_at IS NULL`);

/** Open background jobs; none once the session's process is gone (they died with it). */
export function backgroundOf(id: string, live: boolean): { n: number; label: string | null } {
  if (!live) return { n: 0, label: null };
  const r = bgOpenStmt.get(id) as { n: number; label: string | null };
  return { n: r.n, label: r.label };
}
