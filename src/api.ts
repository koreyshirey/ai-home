import { cfg } from "./config";
import type { McpItem, PluginView, SettingsView, SkillItem, Artifact, Commit, FileDiff, Filters, Message, Overview, Session, SessionTask, Task, TaskDetail, TaskQueue } from "./types";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(path, {
    credentials: "same-origin",
    headers: init.body ? { "content-type": "application/json", ...(init.headers ?? {}) } : init.headers,
    ...init,
  });
  const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new ApiError(r.status, String(body.error ?? r.statusText), body);
  return body as T;
}

export const api = {
  me: () => req<{ username: string; displayName: string; passkeys: number; config?: import("./config").ClientConfig }>("/api/me"),
  setup: (b: { username: string; password: string; displayName: string; code: string }) => req("/api/setup", { method: "POST", body: JSON.stringify(b) }),
  login: (b: { username: string; password: string }) => req("/api/login", { method: "POST", body: JSON.stringify(b) }),
  logout: () => req("/api/logout", { method: "POST" }),
  passkeyLoginOptions: () => req<{ ceremonyId: string; options: unknown }>("/api/passkeys/login/options", { method: "POST" }),
  passkeyLoginVerify: (b: unknown) => req("/api/passkeys/login/verify", { method: "POST", body: JSON.stringify(b) }),
  passkeyRegisterOptions: () => req<{ ceremonyId: string; options: unknown }>("/api/passkeys/register/options", { method: "POST" }),
  passkeyRegisterVerify: (b: unknown) => req("/api/passkeys/register/verify", { method: "POST", body: JSON.stringify(b) }),

  pushVapid: () => req<{ publicKey: string; subscriptions: number }>("/api/push/vapid"),
  pushSubscribe: (subscription: unknown) => req("/api/push/subscribe", { method: "POST", body: JSON.stringify({ subscription }) }),
  pushUnsubscribe: (endpoint: string) => req("/api/push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint }) }),
  pushTest: () => req<{ sent: number }>("/api/push/test", { method: "POST" }),

  settings: () => req<SettingsView>("/api/settings"),
  savePrompt: (text: string) => req("/api/settings/prompt", { method: "PUT", body: JSON.stringify({ text }) }),
  addSkill: (b: Partial<SkillItem>) => req("/api/settings/skills", { method: "POST", body: JSON.stringify(b) }),
  saveSkill: (id: string, b: Partial<SkillItem>) => req(`/api/settings/skills/${id}`, { method: "PUT", body: JSON.stringify(b) }),
  deleteSkill: (id: string) => req(`/api/settings/skills/${id}`, { method: "DELETE" }),
  addMcp: (b: Partial<McpItem>) => req("/api/settings/mcp", { method: "POST", body: JSON.stringify(b) }),
  saveMcp: (id: string, b: Partial<McpItem>) => req(`/api/settings/mcp/${id}`, { method: "PUT", body: JSON.stringify(b) }),
  deleteMcp: (id: string) => req(`/api/settings/mcp/${id}`, { method: "DELETE" }),
  savePlugin: (id: string, b: { enabled?: boolean; values?: Record<string, unknown> }) => req<{ plugin: PluginView }>(`/api/settings/plugins/${id}`, { method: "PUT", body: JSON.stringify(b) }),

  overview: () => req<Overview>("/api/overview"),
  filters: () => req<Filters>("/api/filters"),
  sessions: (q: Record<string, string | number | undefined>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") p.set(k, String(v));
    return req<{ sessions: Session[] }>(`/api/sessions?${p}`);
  },
  session: (id: string) => req<{ session: Session; files: { machine: string; path: string; bytes: number; kind: string }[] }>(`/api/sessions/${id}`),
  messages: (id: string, q: { after?: number; before?: number; limit?: number; all?: boolean } = {}) => {
    const p = new URLSearchParams();
    if (q.after != null) p.set("after", String(q.after));
    if (q.before != null) p.set("before", String(q.before));
    p.set("limit", String(q.limit ?? 400));
    if (q.all) p.set("include", "all");
    return req<{ messages: Message[]; more: boolean }>(`/api/sessions/${id}/messages?${p}`);
  },
  paths: (id: string) => req<{ paths: { path: string; reads: number; writes: number; edits: number }[] }>(`/api/sessions/${id}/paths`),
  patchSession: (id: string, b: Partial<Pick<Session, "name" | "repos" | "effort" | "tasks" | "tags">>) => req<{ session: Session }>(`/api/sessions/${id}`, { method: "PATCH", body: JSON.stringify(b) }),
  archive: (id: string) => req(`/api/sessions/${id}/archive`, { method: "POST" }),
  unarchive: (id: string) => req(`/api/sessions/${id}/unarchive`, { method: "POST" }),
  seen: (id: string, unread = false) => req(`/api/sessions/${id}/seen${unread ? "?unread=1" : ""}`, { method: "POST" }),

  newSession: (b: { machine: string; text: string; name?: string; mode?: string; model?: string; workspace?: { title?: string }; attachments?: { name: string; mime: string; data: string }[] }) => req<{ id: string }>("/api/sessions/new", { method: "POST", body: JSON.stringify(b) }),
  claudeAuth: (machine: string, action: "check" | "probe" | "login" | "code" | "cancel", code?: string) =>
    req<{ ok: boolean }>(`/api/machines/${encodeURIComponent(machine)}/claude-auth/${action}`, { method: "POST", body: JSON.stringify(code ? { code } : {}) }),
  codexAuth: (machine: string, action: "check" | "login" | "cancel") =>
    req<{ ok: boolean }>(`/api/machines/${encodeURIComponent(machine)}/codex-auth/${action}`, { method: "POST", body: "{}" }),
  importSettings: (data: unknown, mode: "merge" | "replace" = "merge") => req<{ ok: boolean; imported: string[] }>("/api/settings/import", { method: "POST", body: JSON.stringify({ data, mode }) }),
  saveGeneral: (b: { defaultProvider: string }) => req<{ ok: boolean }>("/api/settings/general", { method: "PUT", body: JSON.stringify(b) }),
  workspaces: (machine: string) => req<{ workspaces: import("./types").WorkspaceStatus[]; error?: string }>(`/api/machines/${encodeURIComponent(machine)}/workspaces`),
  wsAction: (machine: string, id: string, action: "land" | "save" | "rm" | "title" | "add", body: Record<string, unknown> = {}) =>
    req<{ ok: boolean; code: number; stdout: string; stderr: string }>(`/api/machines/${encodeURIComponent(machine)}/workspaces/${encodeURIComponent(id)}/${action}`, { method: "POST", body: JSON.stringify(body) }),
  send: (id: string, text: string, attachments?: { name: string; mime: string; data: string }[]) =>
    req<{ ok: true; machine: string }>(`/api/sessions/${id}/send`, { method: "POST", body: JSON.stringify({ text, attachments: attachments?.map((a) => ({ name: a.name, mime: a.mime, data: a.data })) }) }),
  fork: (id: string, text: string, machine?: string) => req<{ id: string; machine: string }>(`/api/sessions/${id}/fork`, { method: "POST", body: JSON.stringify({ text, machine }) }),
  interrupt: (id: string) => req(`/api/sessions/${id}/interrupt`, { method: "POST" }),
  stop: (id: string) => req(`/api/sessions/${id}/stop`, { method: "POST" }),
  setMode: (id: string, mode: string) => req(`/api/sessions/${id}/mode`, { method: "POST", body: JSON.stringify({ mode }) }),
  setModel: (id: string, model: string) => req<{ ok: true; live: boolean }>(`/api/sessions/${id}/model`, { method: "POST", body: JSON.stringify({ model }) }),
  artifacts: (id: string) => req<{ artifacts: Artifact[] }>(`/api/sessions/${id}/artifacts`),
  artifact: (aid: number) => req<{ artifact: Artifact & { content: string | null }; prev: { id: number; content: string | null; version: number } | null }>(`/api/artifacts/${aid}`),
  gallery: (q: { kind?: string; q?: string; limit?: number }) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") p.set(k, String(v));
    return req<{ artifacts: (Artifact & { session_name: string; repos: string[] })[]; kinds: { kind: string; n: number }[] }>(`/api/artifacts?${p}`);
  },
  usage: (days: number) => req<import("./Usage").UsageDataT>(`/api/usage?days=${days}`),
  usageLimits: () => req<{ limits: import("./Usage").Account[] }>(`/api/usage/limits`),
  gitRepos: () => req<{ repos: { name: string; n: number; last_at: number | null; claude: number }[] }>("/api/git/repos"),
  gitLog: (q: { repo?: string; q?: string; claude?: string; task?: string; limit?: number; before?: number }) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") p.set(k, String(v));
    return req<{ commits: Commit[] }>(`/api/git/log?${p}`);
  },
  gitGraph: (repo: string, limit = 300) => req<{ commits: Commit[]; heads: Record<string, string> }>(`/api/git/graph?repo=${encodeURIComponent(repo)}&limit=${limit}`),
  gitCommit: (repo: string, sha: string) => req<{ commit: Commit; files: FileDiff[]; truncated: boolean }>(`/api/git/commit?repo=${encodeURIComponent(repo)}&sha=${sha}`),
  sessionCommits: (id: string) => req<{ commits: Commit[] }>(`/api/sessions/${id}/commits`),
  islOpen: (machine: string, cwd: string | null) => req<{ url: string; machine: string; cwd: string | null; reused: boolean }>(`/api/isl/open?machine=${encodeURIComponent(machine)}${cwd ? `&cwd=${encodeURIComponent(cwd)}` : ""}`),
  fsList: (machine: string, path: string) => req<{ path: string; entries: { name: string; type: "dir" | "file" | "link"; size: number | null; mtime: number | null }[] }>(`/api/fs?machine=${encodeURIComponent(machine)}&path=${encodeURIComponent(path)}`),
  fileUrl: (id: string, path: string, machine?: string) => `/api/sessions/${id}/file?path=${encodeURIComponent(path)}${machine ? `&machine=${machine}` : ""}`,
  deploys: (q: { limit?: number; before?: number; repo?: string; q?: string } = {}) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") p.set(k, String(v));
    return req<{ runs: import("./types").DeployRun[]; external: import("./types").SemTask[]; semaphoreUrl: string; semaphoreError: string | null; enabled: boolean }>(`/api/deploys?${p}`);
  },
  deploy: (id: string) => req<{ run: import("./types").DeployRun; semaphoreUrl: string; project: number }>(`/api/deploys/${encodeURIComponent(id)}`),
  deploysActive: () => req<{ active: boolean; enabled: boolean }>("/api/deploys/active"),
  deployTemplates: () => req<{ list: import("./types").Runnable[]; error: string | null }>("/api/deploys/templates"),
  runTemplate: (template: string, override = false, opts: { preview?: boolean; sessionId?: string | null } = {}) =>
    req<{ ok: boolean; message: string; refused?: boolean; request?: string }>("/api/deploys/run", { method: "POST", body: JSON.stringify({ template, override, preview: !!opts.preview, sessionId: opts.sessionId ?? undefined }) }),
  deployCatalog: () => req<{ templates: import("./types").TemplateInfo[]; error: string | null; semaphoreUrl: string; project: number }>("/api/deploys/catalog"),
  deployTemplate: (t: string | number) => req<import("./types").TemplateDetail>(`/api/deploys/template/${encodeURIComponent(String(t))}`),
  deployRequest: (rid: string) => req<{ request: { id: string; run_id: string | null }; run: import("./types").DeployRun | null }>(`/api/deploys/request/${rid}`),
  releaseDeploy: (run: string, override: boolean) => req<{ ok: boolean; message: string }>(`/api/deploys/${encodeURIComponent(run)}/release`, { method: "POST", body: JSON.stringify({ override }) }),
  schedules: () => req<import("./types").SchedulesView>("/api/schedules"),
  saveSchedules: (b: { policy: import("./schedulePolicy").Policy; base: string; note: string }) =>
    req<{ ok: boolean; message?: string; refused?: boolean; request?: string; pending?: boolean }>("/api/schedules", { method: "PUT", body: JSON.stringify(b) }),
  scheduleSave: (rid: string) => req<{ state: "pending" | "done"; at: number; result: { ok: boolean; message: string; refused?: boolean; sha?: string } | null }>(`/api/schedules/save/${rid}`),
  fixDeploy: (run: string, b: { sessionId?: string; machine?: string }) => req<{ ok: true; session: string }>(`/api/deploys/${encodeURIComponent(run)}/fix`, { method: "POST", body: JSON.stringify(b) }),
  sessionDeploys: (id: string) => req<{ runs: import("./types").DeployRun[] }>(`/api/deploys/session/${id}`),
  taskOutput: (tid: number) => req<{ lines: { at: number | null; text: string }[]; status: string | null; error?: string; run: string | null; url: string }>(`/api/deploys/task/${tid}/output`),
  tasks: (q: { filter?: string; effort?: string; q?: string; parked?: boolean }) => {
    const p = new URLSearchParams();
    if (q.filter) p.set("filter", q.filter);
    if (q.effort) p.set("effort", q.effort);
    if (q.q) p.set("q", q.q);
    if (q.parked) p.set("parked", "1");
    return req<{ enabled: boolean; tasks: Task[]; efforts: { name: string; open: number }[]; lastDelivery?: number | null; reconciledAt?: number | null }>(`/api/tasks?${p}`);
  },
  task: (ident: string) => req<TaskDetail>(`/api/tasks/${encodeURIComponent(ident.replace(/^#/, ""))}`),
  sessionTasks: (id: string) => req<{ tasks: SessionTask[] }>(`/api/tasks/by-session/${id}`),
  taskSpawn: (ident: string, b: { machine: string; mode: string; model: string | null; workspace: boolean; note: string; again?: boolean }) =>
    req<{ id: string }>(`/api/tasks/${ident.replace(/^#/, "")}/spawn`, { method: "POST", body: JSON.stringify(b) }),
  taskBrief: (ident: string, note: string) => req<{ brief: string }>(`/api/tasks/${ident.replace(/^#/, "")}/brief?note=${encodeURIComponent(note)}`),
  taskComment: (ident: string, text: string) => req(`/api/tasks/${ident.replace(/^#/, "")}/comment`, { method: "POST", body: JSON.stringify({ text }) }),
  taskClose: (ident: string, text: string) => req(`/api/tasks/${ident.replace(/^#/, "")}/close`, { method: "POST", body: JSON.stringify({ text }) }),
  taskScrap: (ident: string, reason: string) => req(`/api/tasks/${ident.replace(/^#/, "")}/scrap`, { method: "POST", body: JSON.stringify({ reason }) }),
  taskTodo: (ident: string, reason: string) => req(`/api/tasks/${ident.replace(/^#/, "")}/todo`, { method: "POST", body: JSON.stringify({ reason }) }),
  taskCreate: (b: { title: string; text: string; effort: string | null; fromSession?: string }) => req<{ ident: string }>("/api/tasks", { method: "POST", body: JSON.stringify(b) }),
  taskQueue: () => req<{ queue: TaskQueue | null }>("/api/tasks/queue"),
  taskQueueStart: (b: { effort: string; machine: string; limit: number; mode: string }) => req<{ queue: TaskQueue }>("/api/tasks/queue", { method: "POST", body: JSON.stringify(b) }),
  taskQueueCancel: () => req<{ queue: TaskQueue | null }>("/api/tasks/queue", { method: "DELETE" }),
  tasksRefresh: () => req<{ changed: number }>("/api/tasks/refresh", { method: "POST" }),
  permission: (id: string, b: { reqId: string; behavior: "allow" | "deny"; updatedInput?: Record<string, unknown>; message?: string; always?: boolean }) => req(`/api/sessions/${id}/permission`, { method: "POST", body: JSON.stringify(b) }),
};

// Times show in the deployment's zone (config timeZone; the browser's by default).

export function fmtTime(ms: number | null | undefined): string {
  if (!ms) return "";
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toLocaleDateString("en-US", { timeZone: cfg.timeZone }) === now.toLocaleDateString("en-US", { timeZone: cfg.timeZone });
  if (sameDay) return d.toLocaleTimeString("en-US", { timeZone: cfg.timeZone, hour: "numeric", minute: "2-digit" });
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString("en-US", { timeZone: cfg.timeZone, month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

export function fmtDateTime(ms: number | null | undefined): string {
  if (!ms) return "";
  return new Date(ms).toLocaleString("en-US", { timeZone: cfg.timeZone, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

export function fmtAgo(ms: number | null | undefined): string {
  if (!ms) return "";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 14) return `${Math.floor(s / 86400)}d ago`;
  return fmtTime(ms);
}

export function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return (n / 1000).toFixed(n < 10_000 ? 1 : 0) + "k";
  return (n / 1_000_000).toFixed(1) + "M";
}
