export interface Machine {
  id: string;
  hostname: string | null;
  home: string | null;
  os: string | null;
  agent_version: string | null;
  last_seen: number | null;
  online: number;
  hosts: boolean;
  terminals: boolean;
  /** agent ≥ 0.4: Sapling ISL and the file explorer */
  isl: boolean;
  fs: boolean;
  /** agent ≥ 0.5: workspaces (ws) */
  ws?: boolean;
  /** agent ≥ 0.6: Claude Code login can be renewed from here */
  cauth?: boolean;
  /** The agent applies Settings (base prompt, skills, MCP) to the sessions it hosts. */
  settings?: boolean;
  /** model providers besides Claude this agent can run ("codex", …); model values are prefixed "<id>:" */
  providers?: string[];
  /** every provider's models for the New session picker (agent ≥ #557) */
  models?: { provider: string; label: string; models: { value: string; name: string; resolved: string | null }[] }[];
  claude?: ClaudeAuth | null;
  /** Codex can be signed in from here (agent/codex-auth.mjs) */
  xauth?: boolean;
  codex?: CodexAuth | null;
  git: Record<string, GitRepo>;
  git_at: number | null;
}

export interface ClaudeAuth {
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

export interface CodexAuth {
  available: boolean;
  loggedIn: boolean | null;
  method: string | null;
  checkedAt: number | null;
  statusError: string | null;
  login: { state: "starting" | "code" | "done" | "error"; url?: string; code?: string; error?: string; at: number } | null;
}

export interface GitRepo {
  branch: string;
  dirty: number;
  ahead: number;
  behind: number;
  files: string[];
}

export interface Session {
  id: string;
  machine: string;
  machines: string[];
  slug: string | null;
  cwd: string | null;
  name: string | null;
  ai_title: string | null;
  first_prompt: string | null;
  display_name: string;
  started_at: number | null;
  last_at: number | null;
  models: string[];
  branch: string | null;
  version: string | null;
  entrypoint: string | null;
  turns: number;
  tool_calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read: number;
  cache_create: number;
  status: "active" | "archived";
  archived_at: number | null;
  forked_from: string | null;
  continued_from: string | null;
  summary: string | null;
  pruned_at: number | null;
  repos: string[];
  effort: string | null;
  tasks: string[];
  tags: string[];
  set_fields: string[];
  runtime: "none" | "terminal" | "hosted-running" | "hosted-idle";
  runtime_machine: string | null;
  runtime_status: string | null;
  pending: boolean;
  /** Claude replied since you last had this session open (or replied yourself). */
  unread: boolean;
  /** Background jobs (a watcher, a background command or subagent) still running. */
  background: number;
  background_label: string | null;
  can_host_on: string[];
  can_move_to: string[];
  forked_from_name: string | null;
  forks: number;
  artifacts: number;
  model_pref: string | null;
  workspace: SessionWorkspace | null;
  snippet?: string;
}

/** A session's workspace: its own git worktrees on one machine (the design notes). */
export interface SessionWorkspace {
  id: string;
  title: string;
  machine: string;
}

/** One entry of `ws ls --json` on a machine. */
export interface WorkspaceStatus {
  id: string;
  title: string;
  machine: string | null;
  landed: boolean;
  path: string;
  repos: Record<string, { unlanded: number; dirty: number; behind: number; branch?: string; missing?: boolean }>;
}

export interface Message {
  id: number;
  line_no: number;
  uuid: string | null;
  parent_uuid: string | null;
  ts: number | null;
  role: "user" | "assistant";
  kind: string;
  text: string;
  tool_name: string | null;
  tool_input: string | null;
  tool_use_id: string | null;
  tool_summary: string | null;
  is_error: number;
  is_sidechain: number;
  agent_id: string | null;
  model: string | null;
  truncated: number;
  /** kind "image": the artifact holding its bytes (GET /api/artifacts/:id/image). */
  image_id?: number | null;
  /** A local echo of a send: what was attached (image previews as data URLs, other files by name). */
  local?: { images: string[]; files: string[]; afterId: number };
}

export interface Artifact {
  id: number;
  session_id: string;
  uuid: string | null;
  ts: number | null;
  kind: "markdown" | "code" | "html" | "svg" | "data" | "image" | "model" | "pdf" | "edit" | "page" | "other";
  path: string | null;
  title: string | null;
  mime: string | null;
  size: number | null;
  version: number;
  meta: Record<string, unknown>;
  machine: string | null;
  line_no: number | null;
}

export interface Commit {
  repo: string;
  sha: string;
  short: string;
  parents: string | null;
  author: string | null;
  date: number | null;
  subject: string;
  body: string | null;
  claude: number;
  tasks: string[];
  files: number | null;
  additions: number | null;
  deletions: number | null;
  refs: string[];
  sessions: { session_id: string; name: string | null }[];
  deploy?: CommitDeploy | null;
}

export interface FileDiff {
  path: string;
  oldPath: string | null;
  additions: number;
  deletions: number;
  binary: boolean;
  patch: string;
}

export interface Filters {
  repos: { v: string; n: number }[];
  efforts: { v: string; n: number }[];
  tags: { v: string; n: number }[];
  tasks: { v: string; n: number }[];
  machines: string[];
}

export interface Overview {
  machines: Machine[];
  active: Session[];
  counts: Record<string, number>;
}

// Tasks integration (the design notes): Vikunja tasks from the hub's cache.
export type TaskStatus = "todo" | "in-progress" | "in-review" | "completed" | "scrapped";
export type SessionState = "waiting" | "running" | "terminal" | "idle" | "archived";
export type TaskRole = "spawned" | "claimed" | "created" | "referenced" | "manual";
export interface Task {
  id: number;
  ident: string;
  title: string;
  status: TaskStatus;
  done: boolean;
  done_at: number | null;
  labels: string[];
  effort: string | null;
  area: string | null;
  blocked_by: string[];
  assignees: string[];
  priority: number | null;
  due_at: number | null;
  created_at: number | null;
  updated_at: number | null;
  parked: boolean;
  needs_human: boolean;
  ready: boolean;
  orphan: boolean;
  sessions: number;
  best: { id: string; name: string; machine: string | null; state: SessionState; last_at: number | null } | null;
  url: string;
}
export interface TaskSession {
  id: string;
  name: string;
  machine: string | null;
  role: TaskRole;
  state: SessionState;
  last_at: number | null;
  archived_at: number | null;
  summary: string | null;
}
export interface TaskDetail {
  task: Task & { description: string; commits: number };
  sessions: TaskSession[];
  commits: { repo: string; sha: string; short: string; subject: string; date: number; claude: boolean; sessions: string[]; deploy?: CommitDeploy | null }[];
  artifacts: number;
  comments: { id: number; author: string; html: string; created: number | null }[];
  comments_error: string | null;
}
export interface SessionTask {
  ident: string;
  role: TaskRole;
  id: number | null;
  title: string | null;
  status: TaskStatus | null;
  done: boolean;
  labels: string[];
}
export interface TaskQueue {
  effort: string;
  machine: string;
  limit: number;
  mode: string;
  startedAt: number;
  items: { ident: string; title: string; sessionId: string | null; state: "running" | "done" | "scrapped" | "needs-human" | "failed"; startedAt: number; idleSince: number | null; note?: string }[];
  state: "running" | "paused" | "finished" | "cancelled";
  reason: string | null;
}

// ── deploys (the design notes) ──
export type DeployState = "queued" | "held" | "deploying" | "succeeded" | "failed" | "nothing" | "unknown";
export interface CommitDeploy {
  run: string;
  state: DeployState;
  services: string[];
  heldReason: string | null;
  queuePosition: number | null;
  endedAt: number | null;
}
export interface DeployTask {
  id: number;
  name: string;
  template: number;
  status: string;
  startedAt: number | null;
  endedAt: number | null;
}
export interface DeployRun {
  id: string;
  kind: "push" | "manual" | "preview";
  repo: string | null;
  sha: string | null;
  service: string | null;
  by: string | null;
  services: string[];
  state: DeployState;
  heldReason: string | null;
  queuePosition: number | null;
  queuedAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  notes: string[];
  tasks: DeployTask[];
  commits: { repo: string; sha: string; short: string; subject: string | null }[];
  sessions: { session_id: string; name: string | null }[];
}
export interface SemTask {
  id: number;
  template: number;
  templateName: string;
  status: string;
  createdAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  user: string | null;
}
export interface Runnable {
  name: string;
  id: number | null;
  approval: boolean;
}
export interface TemplateInfo {
  id: number | null;
  name: string;
  playbook: string;
  service: string | null;
  runnable: boolean;
  approval: boolean;
  preview: boolean;
  last: { task: number; status: string; at: number | null } | null;
}
export interface TemplateDetail {
  template: TemplateInfo;
  runs: { id: number; status: string; startedAt: number | null; endedAt: number | null; user: string | null; run: string | null }[];
  stats: { runs: number; success: number | null; medianMs: number | null };
  warnings: string[];
  semaphoreUrl: string;
  project: number;
  error: string | null;
}

/** GET /api/schedules (#559): the deploys repo's schedule policy at main. */
export interface SchedulesView {
  policy: import("./schedulePolicy").Policy | null;
  base: string;
  error: string | null;
  identities: string[];
  restrictable: string[];
  activeNow: { id: string; who: string[]; templates: string[]; window: string; why?: string }[];
  templates: string[];
  /** Services by name: what a push, stack_deploy or a restart is judged as. */
  services: string[];
}

// ── Settings (server/settings.ts, docs/USING.md) ──────────────────────
export interface SkillItem { id: string; name: string; description: string; body: string; enabled: boolean; updatedAt: number }
export type McpTransport = "stdio" | "http" | "sse";
export interface McpItem {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransport;
  command: string;
  args: string[];
  env: Record<string, string>;
  url: string;
  headers: Record<string, string>;
  harnesses: string[];
  updatedAt: number;
}
export type PluginFieldType = "text" | "url" | "number" | "secret" | "textarea" | "json" | "boolean";
export interface PluginField {
  key: string;
  label: string;
  type: PluginFieldType;
  help: string;
  placeholder: string;
  required: boolean;
  value: unknown;
  source: "env" | "app" | "file" | "default";
  locked: boolean;
  env: string | null;
  default: unknown;
}
export interface PluginView { id: string; name: string; description: string; docs: string; enabled: boolean; active: boolean; missing: string[]; fields: PluginField[] }
export interface HarnessContext {
  prompts: { path: string; chars: number; preview: string }[];
  skills: { name: string; description: string; path: string }[];
  mcpServers: { name: string; type: string; target: string }[];
}
export interface SettingsView {
  general?: { defaultProvider: string };
  prompt: { text: string; updatedAt: number };
  skills: SkillItem[];
  mcpServers: McpItem[];
  plugins: PluginView[];
  machines: { id: string; at: number; harnesses: Record<string, HarnessContext> }[];
  rev: string;
}
