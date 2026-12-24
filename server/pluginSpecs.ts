// Optional integrations as plugins (docs/PLUGINS.md). Pure: no imports, so
// config.ts can use it before the database exists.
//
// A plugin is a set of fields. Each field's value comes from, first to last:
//   1. its env variable (locked: the UI shows it read-only),
//   2. the value saved in the app (Settings → Plugins),
//   3. the config file (plugins.<id>.<key>),
//   4. its default.
// The value lands at `path` in the live config object, which is where the
// existing modules read it, so a save takes effect without a restart.
//
// A plugin is on when its `enabled` flag says so (app, then file); with no
// flag anywhere it is on when its required fields are set by env, so an
// env-only deployment keeps working.

export type FieldType = "text" | "url" | "number" | "secret" | "textarea" | "json" | "boolean";
export type FieldValue = string | number | boolean | Record<string, unknown>;

export interface FieldSpec {
  key: string;
  label: string;
  type: FieldType;
  path: string;            // where the value goes in config ("vikunja.url", "islHost")
  default: FieldValue;
  env?: string;
  help?: string;
  required?: boolean;      // the plugin does nothing without it
  placeholder?: string;
}

export interface PluginSpec {
  id: string;
  name: string;
  description: string;
  docs: string;            // repo-relative doc
  fields: FieldSpec[];
}

export const PLUGINS: PluginSpec[] = [
  {
    id: "tasks",
    name: "Tasks (Vikunja)",
    description: "A Tasks page over a Vikunja project, sessions linked to the tasks they work on, Resolve and the unattended queue. Sessions use Vikunja's veans CLI (dl.vikunja.io/veans) on the machine.",
    docs: "docs/PLUGINS.md",
    fields: [
      { key: "url", label: "Vikunja API URL", type: "url", path: "vikunja.url", default: "", env: "AIHOME_VIKUNJA_URL", required: true, placeholder: "http://127.0.0.1:3456" },
      { key: "token", label: "API token", type: "secret", path: "vikunja.token", default: "", env: "AIHOME_VIKUNJA_TOKEN", required: true },
      { key: "frontendUrl", label: "Web URL for links", type: "url", path: "vikunja.frontendUrl", default: "", env: "AIHOME_VIKUNJA_FRONTEND", help: "Empty = the API URL." },
      { key: "project", label: "Project id", type: "number", path: "vikunja.project", default: 1, env: "AIHOME_VIKUNJA_PROJECT" },
      { key: "view", label: "Kanban view id", type: "number", path: "vikunja.view", default: 4, env: "AIHOME_VIKUNJA_VIEW", help: "The view whose buckets are the statuses." },
      { key: "buckets", label: "Bucket ids", type: "json", path: "vikunja.buckets", default: { todo: 1, in_progress: 2, in_review: 4, done: 3, scrapped: 5 }, env: "AIHOME_VIKUNJA_BUCKETS" },
      { key: "webhookUrl", label: "Webhook URL", type: "url", path: "vikunja.webhookUrl", default: "", env: "AIHOME_VIKUNJA_WEBHOOK_URL", help: "Where Vikunja reaches this hub's /hooks/vikunja. Empty = no webhook, a 15-minute sync only." },
      { key: "webhookSecret", label: "Webhook secret", type: "secret", path: "vikunja.webhookSecret", default: "", env: "AIHOME_VIKUNJA_WEBHOOK_SECRET" },
      { key: "needsLabel", label: "Needs-you label", type: "text", path: "vikunja.needsLabel", default: "needs-human", help: "Label (without veans:) a session adds when it stops and needs you." },
      { key: "queueIdleMinutes", label: "Queue idle limit (min)", type: "number", path: "queueIdleMinutes", default: 30, env: "AIHOME_QUEUE_IDLE_MIN" },
    ],
  },
  {
    id: "deploys",
    name: "Deploys (Semaphore)",
    description: "A Deploys page for a push-to-deploy pipeline on Semaphore: runs tied to their commits and sessions, Run cards on template calls, a Fix-it session for a failure, and optional schedule rules.",
    docs: "docs/PLUGINS.md",
    fields: [
      { key: "repo", label: "Infrastructure repo", type: "text", path: "deploys.repo", default: "", required: true, help: "Name of the bare repo (under the git directory) that holds the templates." },
      { key: "templatesPath", label: "Templates file", type: "text", path: "deploys.templatesPath", default: "semaphore/templates.yml" },
      { key: "runnablePath", label: "Runnable list", type: "text", path: "deploys.runnablePath", default: "semaphore/runnable.txt" },
      { key: "semaphoreUrl", label: "Semaphore API URL", type: "url", path: "semaphore.url", default: "", env: "AIHOME_SEMAPHORE_URL" },
      { key: "semaphoreToken", label: "Semaphore token", type: "secret", path: "semaphore.token", default: "", env: "AIHOME_SEMAPHORE_TOKEN" },
      { key: "semaphoreProject", label: "Semaphore project id", type: "number", path: "semaphore.project", default: 1, env: "AIHOME_SEMAPHORE_PROJECT" },
      { key: "semaphorePublicUrl", label: "Semaphore web URL", type: "url", path: "semaphore.publicUrl", default: "", env: "AIHOME_SEMAPHORE_PUBLIC_URL", help: "Empty = the API URL." },
      { key: "logFile", label: "Dispatcher log", type: "text", path: "deploys.logFile", default: "", help: "Empty = <git dir>/auto-dispatch.log." },
      { key: "queueDir", label: "Dispatcher queue dir", type: "text", path: "deploys.queueDir", default: "", help: "Empty = <git dir>/deploy-queue." },
      { key: "runnerName", label: "Deploy host name", type: "text", path: "deploys.runnerName", default: "the deploy host", help: "How the UI names the host that answers Run requests." },
      { key: "mcpServer", label: "MCP server for Run cards", type: "text", path: "deploys.mcpServer", default: "infra", help: "Its semaphore_run / semaphore_run_approved / stack_deploy calls get a Run card." },
      { key: "fixBrief", label: "Fix-it brief", type: "textarea", path: "deploys.fixBrief", default: "Find the cause, fix it in the repo, and say what you changed and how you verified it." },
      { key: "agentTemplate", label: "Agent setup template", type: "text", path: "deploys.agentTemplate", default: "", help: "A template that restarts a machine agent: Run warns how many sessions it cuts off." },
      { key: "agentMachine", label: "…on machine", type: "text", path: "deploys.agentMachine", default: "" },
      { key: "schedulesPath", label: "Schedule rules file", type: "text", path: "schedules.path", default: "", help: "A policy file in the repo; empty = no Schedules page." },
      { key: "ownerIdentity", label: "Your identity in the rules", type: "text", path: "schedules.ownerIdentity", default: "owner" },
    ],
  },
  {
    id: "git",
    name: "Git",
    description: "The Commits page and per-session commits (from bare repos mounted on the hub), per-session workspaces (git worktrees, when a machine has the ws tool) and Sapling ISL.",
    docs: "docs/PLUGINS.md",
    fields: [
      { key: "gitDir", label: "Git directory (on the hub)", type: "text", path: "gitDir", default: "/git", env: "AIHOME_GIT_DIR", help: "Bare repos (or working trees) to scan. Read-only is enough." },
      { key: "islHost", label: "ISL hostname", type: "text", path: "islHost", default: "", env: "AIHOME_ISL_HOST", help: "A second hostname for this hub that serves Sapling ISL; empty = no ISL." },
    ],
  },
  {
    id: "dictation",
    name: "Dictation",
    description: "A mic button in the composer: speech to text through a Wyoming server (e.g. wyoming-faster-whisper). Audio goes only to that server.",
    docs: "docs/PLUGINS.md",
    fields: [
      { key: "host", label: "Wyoming host", type: "text", path: "sttHost", default: "", env: "AIHOME_STT_HOST", required: true, placeholder: "127.0.0.1" },
      { key: "port", label: "Port", type: "number", path: "sttPort", default: 10300, env: "AIHOME_STT_PORT" },
    ],
  },
  {
    id: "oidc",
    name: "OpenID Connect sign-in",
    description: "A \"Sign in with …\" button through any OpenID Connect provider (Authentik, Authelia, Keycloak, Pocket ID, Google…). Only the users or groups you list get in; the local login always stays. The first allowed sign-in can create the account.",
    docs: "docs/SIGN-IN.md",
    fields: [
      { key: "issuer", label: "Issuer URL", type: "url", path: "oidc.issuer", default: "", env: "AIHOME_OIDC_ISSUER", required: true, placeholder: "https://auth.example.com/application/o/ai-home/", help: "Its /.well-known/openid-configuration must answer. Register <your AI Home URL>/auth/oidc/callback as the redirect URI." },
      { key: "clientId", label: "Client ID", type: "text", path: "oidc.clientId", default: "", env: "AIHOME_OIDC_CLIENT_ID", required: true },
      { key: "clientSecret", label: "Client secret", type: "secret", path: "oidc.clientSecret", default: "", env: "AIHOME_OIDC_CLIENT_SECRET", help: "Empty for a public client (PKCE only)." },
      { key: "allowedUsers", label: "Allowed users", type: "text", path: "oidc.allowedUsers", default: "", env: "AIHOME_OIDC_ALLOWED_USERS", placeholder: "you@example.com", help: "Comma-separated emails (verified) or subject ids. This or allowed groups is required." },
      { key: "allowedGroups", label: "Allowed groups", type: "text", path: "oidc.allowedGroups", default: "", env: "AIHOME_OIDC_ALLOWED_GROUPS", help: "Comma-separated; matched against the groups claim." },
      { key: "groupsClaim", label: "Groups claim", type: "text", path: "oidc.groupsClaim", default: "groups" },
      { key: "scopes", label: "Scopes", type: "text", path: "oidc.scopes", default: "openid email profile", env: "AIHOME_OIDC_SCOPES" },
      { key: "label", label: "Button label", type: "text", path: "oidc.label", default: "Sign in with SSO", env: "AIHOME_OIDC_LABEL" },
    ],
  },
  {
    id: "sso",
    name: "Central sign-in",
    description: "An extra way in through a separate auth service that signs its answers. The local login always stays.",
    docs: "docs/PLUGINS.md",
    fields: [
      { key: "key", label: "Hub key", type: "secret", path: "centralAuth.key", default: "", env: "AIHOME_AUTH_KEY", required: true },
      { key: "publicUrl", label: "Auth public URL", type: "url", path: "centralAuth.publicUrl", default: "", env: "AIHOME_AUTH_PUBLIC_URL", required: true, help: "The button goes to <url>/login?rd=<here>." },
      { key: "url", label: "Auth verify URL", type: "url", path: "centralAuth.url", default: "http://127.0.0.1:8894", env: "AIHOME_AUTH_URL" },
      { key: "cookie", label: "Session cookie", type: "text", path: "centralAuth.cookie", default: "auth_session", env: "AIHOME_AUTH_COOKIE" },
      { key: "label", label: "Button label", type: "text", path: "centralAuth.label", default: "Sign in with SSO" },
    ],
  },
];

export type Layer = Record<string, { enabled?: boolean; [key: string]: unknown }>;

function coerce(f: FieldSpec, v: unknown): FieldValue | undefined {
  if (v === undefined || v === null) return undefined;
  switch (f.type) {
    case "number": {
      const n = typeof v === "number" ? v : Number(v);
      return Number.isFinite(n) && String(v) !== "" ? n : undefined;
    }
    case "boolean":
      return typeof v === "boolean" ? v : v === "true" || v === "1";
    case "json":
      if (typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
      try {
        const o = JSON.parse(String(v));
        return o && typeof o === "object" && !Array.isArray(o) ? o : undefined;
      } catch {
        return undefined;
      }
    default:
      return typeof v === "string" ? v : String(v);
  }
}

/** The env value of a field, if set. */
export function envValue(f: FieldSpec, env: Record<string, string | undefined>): FieldValue | undefined {
  return f.env && env[f.env] !== undefined && env[f.env] !== "" ? coerce(f, env[f.env]) : undefined;
}

/** Resolve one field: env, app, file, default. */
export function resolveField(f: FieldSpec, pluginId: string, env: Record<string, string | undefined>, app: Layer, file: Layer): { value: FieldValue; source: "env" | "app" | "file" | "default" } {
  const e = envValue(f, env);
  if (e !== undefined) return { value: f.type === "json" ? { ...(f.default as object), ...(e as object) } : e, source: "env" };
  const a = coerce(f, app[pluginId]?.[f.key]);
  if (a !== undefined) return { value: a, source: "app" };
  const fl = coerce(f, file[pluginId]?.[f.key]);
  if (fl !== undefined) return { value: f.type === "json" ? { ...(f.default as object), ...(fl as object) } : fl, source: "file" };
  return { value: f.default, source: "default" };
}

/** Is the plugin switched on (before its required fields are checked)? */
export function pluginEnabled(p: PluginSpec, env: Record<string, string | undefined>, app: Layer, file: Layer): boolean {
  const a = app[p.id]?.enabled;
  if (typeof a === "boolean") return a;
  const fl = file[p.id]?.enabled;
  if (typeof fl === "boolean") return fl;
  const req = p.fields.filter((f) => f.required);
  return req.length > 0 && req.every((f) => !!envValue(f, env));
}

function setPath(target: Record<string, any>, path: string, value: unknown) {
  const parts = path.split(".");
  let o = target;
  for (const k of parts.slice(0, -1)) o = o[k] ??= {};
  o[parts[parts.length - 1]] = value;
}

/**
 * Write every plugin's resolved values into the live config (in place, so
 * modules holding a reference to config.vikunja etc. see the change) and
 * return which plugins are on. A plugin that is off still gets its values
 * (harmless); features() decides what runs.
 */
export function applyPlugins(target: Record<string, any>, env: Record<string, string | undefined>, app: Layer, file: Layer): Record<string, boolean> {
  const on: Record<string, boolean> = {};
  for (const p of PLUGINS) {
    for (const f of p.fields) {
      let v = resolveField(f, p.id, env, app, file).value;
      if (typeof v === "string" && (f.type === "url")) v = v.replace(/\/$/, "");
      setPath(target, f.path, v);
    }
    on[p.id] = pluginEnabled(p, env, app, file);
  }
  // Fallbacks between fields.
  if (!target.vikunja.frontendUrl) target.vikunja.frontendUrl = target.vikunja.url;
  if (!target.semaphore.publicUrl) target.semaphore.publicUrl = target.semaphore.url;
  return on;
}
