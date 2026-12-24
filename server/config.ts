// Hub configuration (docs/CONFIGURATION.md).
//
// Two sources, env first:
//   - AIHOME_* environment variables: secrets, ports, URLs (the compose file).
//   - A deployment file, AIHOME_CONFIG (default <dataDir>/config.json): the
//     non-secret, per-person settings — names, folder layout, effort maps and
//     which optional integrations are on. A missing file is fine: the hub runs
//     with generic defaults and every optional integration off.
//
// Nothing here may default to one person's deployment: a fresh install must
// work on localhost with only AIHOME_AGENT_TOKEN set.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyPlugins, type Layer } from "./pluginSpecs";

// An empty variable counts as unset (compose passes `${VAR:-}` as "").
const env: Record<string, string | undefined> = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== ""));
const dataDir = env.AIHOME_DATA_DIR ?? "/appdata";
const configFile = env.AIHOME_CONFIG ?? join(dataDir, "config.json");

type Json = Record<string, unknown>;
function loadFile(): { file: Json; error: string | null } {
  if (!existsSync(configFile)) return { file: {}, error: env.AIHOME_CONFIG ? `${configFile} not found` : null };
  try {
    const f = JSON.parse(readFileSync(configFile, "utf8"));
    return f && typeof f === "object" && !Array.isArray(f) ? { file: f as Json, error: null } : { file: {}, error: `${configFile}: not a JSON object` };
  } catch (e) {
    return { file: {}, error: `${configFile}: ${(e as Error).message}` };
  }
}
const { file, error: configError } = loadFile();
if (configError) console.error(`[config] ${configError}; running with defaults`);

const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : d);
const num = (v: unknown, d: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d;
const strMap = (v: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(obj(v)).filter(([, x]) => typeof x === "string")) as Record<string, string>;
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const noSlash = (s: string) => s.replace(/\/$/, "");

// The config file's plugins section (pluginSpecs.ts): { "<plugin>": { "enabled": true, "<field>": … } }.
const filePlugins = obj(file.plugins) as Layer;

const port = num(env.AIHOME_PORT, 8893);
const rpId = env.AIHOME_RP_ID ?? str(file.rpId, "localhost");

const config = {
  configFile,
  configError,
  port,
  // SQLite index, raw transcript copies, users/passkeys. Back this up.
  dataDir,
  // The hostname browsers use; passkeys are bound to it.
  rpId,
  // The full origin browsers use. Defaults to https://<rpId>, or
  // http://localhost:<port> on localhost (passkeys accept plain http there only).
  origin: noSlash(env.AIHOME_ORIGIN ?? str(file.origin, rpId === "localhost" ? `http://localhost:${port}` : `https://${rpId}`)),
  sessionDays: num(env.AIHOME_SESSION_DAYS, 90),
  // Shared secret the machine agents present on /ws/agent; empty = no agent may connect.
  agentToken: env.AIHOME_AGENT_TOKEN ?? "",
  // Transcript bodies are pruned this long after a session's last activity;
  // the index row and its summary stay.
  retentionDays: num(env.AIHOME_RETENTION_DAYS, 365),
  // App sessions (the design notes): same pruning, their own clock.
  appRetentionDays: num(env.AIHOME_APP_RETENTION_DAYS, 365),
  // A session the first backfill finds with no activity in this many days
  // lands as archived, so the lists start clean.
  backfillActiveDays: num(env.AIHOME_BACKFILL_ACTIVE_DAYS, 7),
  // How long an agent may go quiet before its machine shows offline.
  agentTimeoutMs: num(env.AIHOME_AGENT_TIMEOUT_MS, 45_000),

  // ── who and where ──────────────────────────────────────────────────────
  // How notes the hub writes into sessions name the person ("From Sam: …").
  // Empty = the first account's display name.
  owner: str(file.owner),
  // Machine preselected for new sessions, deploy fixes and the task queue;
  // empty = the first machine online.
  defaultMachine: str(file.defaultMachine),
  // The folder under $HOME that sessions start in; its subfolders are the
  // "repos" a session touched. Keep it the same as the agent's AIHOME_SESSION_CWD.
  projectsDir: str(env.AIHOME_PROJECTS_DIR ?? file.projectsDir, "projects").replace(/^~\//, "").replace(/\/$/, ""),
  // Other folders under $HOME that count as a repo when a session touches
  // them: { "<repo name>": "<path under $HOME>" }, e.g. { "notes": "notes" }.
  pathRepos: strMap(file.pathRepos),
  // Repos that never decide a session's primary repo (notes, dotfiles).
  metaRepos: strList(file.metaRepos),
  // Time zone for day boundaries (Usage) and dates in briefs and summaries;
  // the browser shows times in it too.
  timeZone: env.AIHOME_TZ ?? str(file.timeZone, env.TZ || "UTC"),
  // Host suffixes the Inspector treats as yours (links open without a warning).
  ownHosts: strList(file.ownHosts),

  // ── efforts: optional labels that group sessions ───────────────────────
  // Default effort for a session whose first repo is one of these; a hand
  // edit always wins.
  repoEfforts: strMap(file.repoEfforts),
  // Task labels (veans:<slug>) whose slug is not the effort name slugified.
  labelEfforts: strMap(file.labelEfforts),
  // The skill a task brief tells the session to load first, by effort / area.
  effortSkills: strMap(file.effortSkills),
  areaSkills: strMap(file.areaSkills),

  // ── optional integrations: plugins (pluginSpecs.ts, docs/PLUGINS.md) ──
  // Filled from env / app settings / the config file by applyPlugins below
  // and again whenever a plugin is saved in the app (server/plugins.ts).
  gitDir: "/git",
  islHost: "",
  sttHost: "",
  sttPort: 10300,
  queueIdleMinutes: 30,
  centralAuth: { key: "", url: "", publicUrl: "", cookie: "", label: "" },
  oidc: { issuer: "", clientId: "", clientSecret: "", allowedUsers: "", allowedGroups: "", groupsClaim: "", scopes: "", label: "" },
  deploys: {
    repo: "", templatesPath: "", runnablePath: "", mcpServer: "", fixBrief: "",
    agentTemplate: "", agentMachine: "", logFile: "", queueDir: "", runnerName: "",
  },
  schedules: { path: "", ownerIdentity: "" },
  semaphore: { url: "", token: "", project: 1, publicUrl: "" },
  vikunja: {
    url: "", token: "", project: 1, view: 4, webhookUrl: "", webhookSecret: "",
    buckets: {} as Record<string, number>, frontendUrl: "", needsLabel: "",
  },
  /** Which plugins are switched on (features() also checks required fields). */
  pluginsOn: {} as Record<string, boolean>,
  filePlugins,

  get transcriptsDir() {
    return join(this.dataDir, "transcripts");
  },
  get dbFile() {
    return join(this.dataDir, "ai-home.sqlite");
  },
};

config.pluginsOn = applyPlugins(config, env, {}, filePlugins);

/** Which optional integrations are on; the UI hides what is off. */
export function features() {
  const on = config.pluginsOn;
  const deploys = !!(on.deploys && config.deploys.repo);
  return {
    tasks: !!(on.tasks && config.vikunja.url && config.vikunja.token),
    deploys,
    schedules: deploys && !!config.schedules.path,
    git: !!on.git,
    isl: !!(on.git && config.islHost),
    workspaces: !!on.git,
    stt: !!(on.dictation && config.sttHost),
    oidc: on.oidc && config.oidc.issuer && config.oidc.clientId && (config.oidc.allowedUsers || config.oidc.allowedGroups) ? { loginUrl: "/auth/oidc/login", label: config.oidc.label } : null,
    centralAuth: on.sso && config.centralAuth.key && config.centralAuth.publicUrl ? { loginUrl: config.centralAuth.publicUrl, label: config.centralAuth.label } : null,
  };
}

/** The settings the browser needs (no secrets). */
export function clientConfig(owner: string, defaultProvider = "claude") {
  return {
    owner,
    defaultProvider,
    timeZone: config.timeZone,
    features: features(),
    defaultMachine: config.defaultMachine,
    projectsDir: config.projectsDir,
    metaRepos: config.metaRepos,
    ownHosts: config.ownHosts,
    tasksUrl: config.vikunja.frontendUrl,
    needsLabel: config.vikunja.needsLabel,
    queueIdleMinutes: config.queueIdleMinutes,
    deploys: { repo: config.deploys.repo, mcpServer: config.deploys.mcpServer, runnerName: config.deploys.runnerName },
    schedules: { ownerIdentity: config.schedules.ownerIdentity },
  };
}

export type ClientConfig = ReturnType<typeof clientConfig>;
export default config;
