// Terminal relay: a browser opens a PTY on a machine through its agent; the
// hub only routes frames and remembers which browser owns which terminal.
import type { WSContext } from "hono/ws";
import { sendToMachine } from "./agents";

interface Term {
  ws: WSContext;
  machine: string;
}

const terms = new Map<string, Term>();

/** Browser → hub. Returns true if the message was a terminal message. */
export function uiTermMessage(ws: WSContext, m: Record<string, unknown>): boolean {
  const t = String(m.t ?? "");
  if (!t.startsWith("term.")) return false;
  const termId = String(m.termId ?? "");
  if (!termId) return true;
  try {
    if (t === "term.open") {
      const machine = String(m.machine ?? "");
      terms.set(termId, { ws, machine });
      sendToMachine(machine, { t: "term.open", termId, cols: Number(m.cols ?? 80), rows: Number(m.rows ?? 24), cwd: typeof m.cwd === "string" ? m.cwd : undefined });
    } else {
      const term = terms.get(termId);
      if (!term || term.ws !== ws) return true;
      if (t === "term.close") terms.delete(termId);
      sendToMachine(term.machine, { ...m, termId });
    }
  } catch (e) {
    ws.send(JSON.stringify({ t: "term.exit", termId, code: -1, error: (e as Error).message }));
    terms.delete(termId);
  }
  return true;
}

/** Agent → hub. Returns true if handled. */
export function agentTermMessage(machine: string, m: Record<string, unknown>): boolean {
  const t = String(m.t ?? "");
  if (!t.startsWith("term.")) return false;
  const termId = String(m.termId ?? "");
  const term = terms.get(termId);
  if (!term || term.machine !== machine) return true;
  try {
    term.ws.send(JSON.stringify(m));
  } catch {
    terms.delete(termId);
    try {
      sendToMachine(machine, { t: "term.close", termId });
    } catch {}
  }
  if (t === "term.exit") terms.delete(termId);
  return true;
}

/** A browser socket closed: kill its terminals. */
export function uiGone(ws: WSContext) {
  for (const [termId, term] of terms) {
    if (term.ws !== ws) continue;
    terms.delete(termId);
    try {
      sendToMachine(term.machine, { t: "term.close", termId });
    } catch {}
  }
}

/** An agent went away: tell owners their terminals died. */
export function agentGoneTerms(machine: string) {
  for (const [termId, term] of terms) {
    if (term.machine !== machine) continue;
    terms.delete(termId);
    try {
      term.ws.send(JSON.stringify({ t: "term.exit", termId, code: -1, error: `${machine} disconnected` }));
    } catch {}
  }
}
