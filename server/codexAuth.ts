// Codex login per machine (agent/codex-auth.mjs), like claudeAuth.ts: the agent
// owns the device-code flow and sends its whole state on every change; the hub
// keeps the latest, shows it on the machine and in Settings → Accounts, and
// relays the browser's commands down. No token passes through here.
import { broadcast, listMachines, sendToMachine } from "./agents";

export interface CodexAuthState {
  available: boolean;
  loggedIn: boolean | null;
  method: string | null;
  checkedAt: number | null;
  statusError: string | null;
  login: { state: "starting" | "code" | "done" | "error"; url?: string; code?: string; error?: string; at: number } | null;
}

const states = new Map<string, CodexAuthState>();

export function codexAuthFor(machine: string): CodexAuthState | null {
  return states.get(machine) ?? null;
}

export function agentCodexAuthMessage(machine: string, m: Record<string, unknown>): boolean {
  if (m.t !== "xauth") return false;
  const { t: _t, ...rest } = m;
  states.set(machine, rest as unknown as CodexAuthState);
  broadcast("machines", { machines: listMachines() });
  return true;
}

export function agentGoneCodexAuth(machine: string) {
  states.delete(machine);
}

export function codexAuthCommand(machine: string, action: string) {
  if (!["check", "login", "cancel"].includes(action)) throw new Error("action: check, login or cancel");
  sendToMachine(machine, { t: "xauth.cmd", action });
}
