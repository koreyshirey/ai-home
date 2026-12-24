// The deployment's settings, from GET /api/me (server/config.ts clientConfig).
// A module-level store: set once when /api/me answers, before the main UI
// renders, then read anywhere. Defaults = a fresh install with every optional
// integration off.
import { setOwnerIdentity } from "./schedulePolicy";

export interface ClientConfig {
  owner: string;
  /** The harness New session preselects (Settings → Accounts). */
  defaultProvider: string;
  timeZone: string;
  features: {
    tasks: boolean;
    deploys: boolean;
    schedules: boolean;
    git: boolean;
    workspaces: boolean;
    isl: boolean;
    stt: boolean;
    centralAuth: { loginUrl: string; label: string } | null;
  };
  defaultMachine: string;
  projectsDir: string;
  metaRepos: string[];
  ownHosts: string[];
  tasksUrl: string;
  needsLabel: string;
  queueIdleMinutes: number;
  deploys: { repo: string; mcpServer: string; runnerName: string };
  schedules: { ownerIdentity: string };
}

const browserZone = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
})();

export const cfg: ClientConfig = {
  owner: "",
  defaultProvider: "claude",
  timeZone: browserZone,
  features: { tasks: false, deploys: false, schedules: false, git: false, workspaces: false, isl: false, stt: false, centralAuth: null },
  defaultMachine: "",
  projectsDir: "projects",
  metaRepos: [],
  ownHosts: [],
  tasksUrl: "",
  needsLabel: "needs-human",
  queueIdleMinutes: 30,
  deploys: { repo: "", mcpServer: "infra", runnerName: "the deploy host" },
  schedules: { ownerIdentity: "owner" },
};

export function setConfig(c: Partial<ClientConfig> | undefined): void {
  if (!c) return;
  Object.assign(cfg, {
    ...c,
    timeZone: c.timeZone || browserZone,
    features: { ...cfg.features, ...(c.features ?? {}) },
    deploys: { ...cfg.deploys, ...(c.deploys ?? {}) },
    schedules: { ...cfg.schedules, ...(c.schedules ?? {}) },
  });
  setOwnerIdentity(cfg.schedules.ownerIdentity, cfg.owner);
}

/** The person's name for UI copy: the configured owner, else "you". */
export const ownerLabel = () => cfg.owner || "You";

/** A task's page in the tracker, or null when the tasks integration has no URL. */
export const taskUrl = (ident: string) => (cfg.tasksUrl ? `${cfg.tasksUrl}/tasks/by-index/${ident.replace(/^#/, "")}` : null);

/** Is this repo a meta repo (notes, dotfiles) that never names a session's project? */
export const isMetaRepo = (r: string) => cfg.metaRepos.includes(r);

/** "/home/sam/x" or "/Users/sam/x" → "~/x". */
export const tildify = (p: string) => p.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");

/** The MCP tools that run a deploy template, given the configured server name. */
export function templateToolRe(): RegExp | null {
  if (!cfg.features.deploys) return null;
  const s = cfg.deploys.mcpServer.replace(/[^A-Za-z0-9_-]/g, "");
  return new RegExp(`^mcp__${s}__(semaphore_run|semaphore_run_approved|stack_deploy)$`);
}
