// Claude Code login per machine (agent/claude-auth.mjs). The agent owns the
// flow and sends its whole state on every change; the hub keeps the latest,
// shows it on the machine row, pushes once when a login breaks, and relays
// the browser's commands down. The one-time code passes through here; no
// token ever does.
import { broadcast, listMachines, sendToMachine } from "./agents";
import { sendToAll } from "./push";

export interface ClaudeAuthState {
  loggedIn: boolean | null;
  authMethod: string | null;
  subscriptionType: string | null;
  expiresAt: number | null;
  checkedAt: number | null;
  statusError: string | null;
  broken: { at: number; error: string } | null;
  probe: { at: number; ok: boolean | null; error?: string } | null;
  login: { state: "starting" | "url" | "submitting" | "done" | "error"; url?: string | null; error?: string | null; at: number } | null;
}

const states = new Map<string, ClaudeAuthState>();

export function claudeAuthFor(machine: string): ClaudeAuthState | null {
  return states.get(machine) ?? null;
}

export function agentClaudeAuthMessage(machine: string, m: Record<string, unknown>): boolean {
  if (m.t !== "cauth") return false;
  const { t: _t, ...rest } = m;
  const next = rest as unknown as ClaudeAuthState;
  const prev = states.get(machine);
  states.set(machine, next);
  const nowBroken = !!next.broken || next.loggedIn === false;
  const wasBroken = !!prev && (!!prev.broken || prev.loggedIn === false);
  if (nowBroken && !wasBroken) {
    sendToAll({
      title: `Claude login on ${machine}`,
      body: next.loggedIn === false ? "Signed out. Tap to sign in again." : "The login expired and could not refresh. Tap to sign in again.",
      tag: `cauth:${machine}`,
      url: `/?claude-login=${encodeURIComponent(machine)}`,
      kind: "error",
    }).catch(() => {});
  }
  broadcast("machines", { machines: listMachines() });
  return true;
}

export function agentGoneClaudeAuth(machine: string) {
  states.delete(machine);
}

const ACTIONS = new Set(["check", "probe", "login", "code", "cancel"]);

export function claudeAuthCommand(machine: string, action: string, code?: string) {
  if (!ACTIONS.has(action)) throw new Error(`unknown action ${action}`);
  sendToMachine(machine, { t: "cauth.cmd", action, ...(action === "code" ? { code: String(code ?? "").slice(0, 600) } : {}) });
}
