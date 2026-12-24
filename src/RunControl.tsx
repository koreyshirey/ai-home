import { useEffect, useRef, useState } from "react";
import { api, fmtAgo } from "./api";
import type { DeployRun, Message, TemplateInfo } from "./types";
import { toast } from "./ui";
import { useLive } from "./useLive";
import { navigate } from "./Tasks";
import { openLink } from "./Markdown";
import { cfg, templateToolRe } from "./config";

// Templates in chat (the design notes): a card wherever a session names one,
// and the one Run flow every surface shares (warnings → Run / Preview →
// refusal → Run anyway → live status).

export const templateUrl = (t: TemplateInfo) => `/deploys/template/${encodeURIComponent(String(t.id ?? t.name))}`;

// ── the catalog, fetched once and shared ──
type Catalog = Awaited<ReturnType<typeof api.deployCatalog>>;
let catalogP: Promise<Catalog> | null = null;
let catalogAt = 0;
export function loadCatalog(): Promise<Catalog> {
  // Deploys integration off: no catalog, so no Run cards anywhere.
  if (!cfg.features.deploys) return Promise.reject(new Error("deploys are off"));
  if (!catalogP || Date.now() - catalogAt > 120_000) {
    catalogAt = Date.now();
    catalogP = api.deployCatalog().catch((e) => {
      catalogP = null;
      throw e;
    });
  }
  return catalogP;
}
export function useCatalog(): Catalog | null {
  const [c, setC] = useState<Catalog | null>(null);
  useEffect(() => {
    let on = true;
    loadCatalog().then((x) => on && setC(x)).catch(() => {});
    return () => {
      on = false;
    };
  }, []);
  return c;
}

// ── finding templates in what a session said or did ──
const ID_RE = /\b(?:semaphore\s+)?(?:template|tpl)s?\s*#?(\d{1,4})\b/gi;
const QUOTED_RE = /`([^`\n]{3,60})`|template\s+['"“]([^'"”\n]{3,60})['"”]/gi;

/** Templates a reply names: "template 124", "tpl 73", `setup git-hooks`, template 'setup vikunja'. At most 4. */
export function findTemplates(text: string, list: TemplateInfo[]): TemplateInfo[] {
  if (!text || !list.length) return [];
  const byId = new Map(list.filter((t) => t.id).map((t) => [t.id!, t]));
  const byName = new Map(list.map((t) => [t.name.toLowerCase(), t]));
  const out = new Map<string, TemplateInfo>();
  // Skip code fences: a pasted log or file names templates by the dozen.
  const prose = text.replace(/```[\s\S]*?```/g, " ");
  for (const m of prose.matchAll(ID_RE)) {
    const t = byId.get(Number(m[1]));
    if (t) out.set(t.name, t);
  }
  for (const m of prose.matchAll(QUOTED_RE)) {
    const t = byName.get((m[1] ?? m[2] ?? "").trim().toLowerCase());
    if (t) out.set(t.name, t);
  }
  return [...out.values()].slice(0, 4);
}

/** The template a deploys-MCP call (config deploys.mcpServer) ran or was refused: semaphore_run(_approved), stack_deploy. */
export function templateOfTool(m: Message, list: TemplateInfo[]): TemplateInfo | null {
  const name = m.tool_name ?? "";
  if (!templateToolRe()?.test(name)) return null;
  let input: Record<string, unknown> = {};
  try {
    input = JSON.parse(m.tool_input ?? "{}");
  } catch {
    return null;
  }
  if (name.endsWith("stack_deploy")) {
    const svc = String(input.service ?? "");
    return list.find((t) => t.service === svc && !/^update /.test(t.name)) ?? null;
  }
  const v = String(input.template ?? "").trim();
  return list.find((t) => String(t.id) === v || t.name === v) ?? null;
}

// ── the run flow ──
const GLYPH: Record<string, { g: string; cls: string }> = {
  success: { g: "✓", cls: "text-emerald-400" },
  succeeded: { g: "✓", cls: "text-emerald-400" },
  error: { g: "✗", cls: "text-red-400" },
  failed: { g: "✗", cls: "text-red-400" },
  stopped: { g: "✗", cls: "text-red-400" },
  running: { g: "⟳", cls: "text-amber-300" },
  deploying: { g: "⟳", cls: "text-amber-300" },
  waiting: { g: "◷", cls: "text-zinc-300" },
  queued: { g: "◷", cls: "text-zinc-300" },
  held: { g: "⏸", cls: "text-sky-300" },
};
export const glyphOf = (s: string) => GLYPH[s] ?? { g: "·", cls: "text-zinc-500" };

type Phase = { k: "idle" } | { k: "confirm"; preview: boolean; warnings: string[] | null } | { k: "busy" } | { k: "refused"; preview: boolean; why: string } | { k: "queued"; request: string; run: DeployRun | null } | { k: "error"; msg: string };

/**
 * Run / Preview for one template, with its warnings first. `sessionId` ties
 * the run to that session: its chip shows it and the outcome is posted back.
 */
export function RunControl({ t, sessionId, compact }: { t: TemplateInfo; sessionId?: string | null; compact?: boolean }) {
  const [ph, setPh] = useState<Phase>({ k: "idle" });
  const reqId = ph.k === "queued" ? ph.request : null;
  const runId = ph.k === "queued" ? ph.run?.id ?? null : null;
  const poll = useRef(() => {});
  poll.current = () => {
    if (!reqId) return;
    api
      .deployRequest(reqId)
      .then((r) => setPh((p) => (p.k === "queued" && p.request === reqId ? { ...p, run: r.run } : p)))
      .catch(() => {});
  };
  // Until the queue line names the run, ask; after that the broadcast is enough.
  useEffect(() => {
    if (!reqId || runId) return;
    const iv = setInterval(() => poll.current(), 2000);
    return () => clearInterval(iv);
  }, [reqId, runId]);
  useLive((e) => {
    if ((e.t === "deploys" && runId && e.runs.includes(runId)) || e.t === "resync") poll.current();
  });

  async function ask(preview: boolean) {
    setPh({ k: "confirm", preview, warnings: null });
    const d = await api.deployTemplate(t.id ?? t.name).catch(() => null);
    setPh((p) => (p.k === "confirm" ? { ...p, warnings: d?.warnings ?? [] } : p));
  }
  async function go(preview: boolean, override: boolean) {
    setPh({ k: "busy" });
    try {
      const r = await api.runTemplate(t.name, override, { preview, sessionId });
      if (r.ok && r.request) {
        toast(r.message.split("\n")[0] || `queued ${t.name}`);
        setPh({ k: "queued", request: r.request, run: null });
      } else if (r.refused) setPh({ k: "refused", preview, why: r.message });
      else setPh({ k: "error", msg: r.message });
    } catch (e) {
      setPh({ k: "error", msg: (e as Error).message });
    }
  }

  const btn = "rounded px-2 py-0.5 border border-zinc-700 hover:bg-zinc-800 text-small whitespace-nowrap disabled:opacity-50";
  if (!t.runnable) return null;
  if (ph.k === "idle" || ph.k === "error")
    return (
      <span className="inline-flex items-center gap-1.5 flex-wrap">
        <button type="button" className={`${btn} text-emerald-300`} disabled={!t.id} title={t.id ? `queue template ${t.id} on ${cfg.deploys.runnerName}` : "no id yet"} onClick={() => ask(false)}>
          ▶ Run
        </button>
        {t.preview && (
          <button type="button" className={btn} title="check_only: shows what would change, writes nothing" onClick={() => ask(true)}>
            Preview
          </button>
        )}
        {ph.k === "error" && <span className="text-small text-red-300">{ph.msg}</span>}
      </span>
    );
  if (ph.k === "confirm")
    return (
      <div className={`space-y-1 ${compact ? "" : "pt-1"}`}>
        {ph.warnings === null ? (
          <div className="text-small text-zinc-500">Checking…</div>
        ) : (
          ph.warnings.map((w, i) => (
            <div key={i} className="text-small text-amber-300">
              ⚠ {w}
            </div>
          ))
        )}
        <div className="flex gap-1.5 items-center">
          <button type="button" className={`${btn} text-emerald-300 !border-emerald-700`} disabled={ph.warnings === null} onClick={() => go(ph.preview, false)}>
            {ph.preview ? "Preview" : "Run"} {t.name}
          </button>
          <button type="button" className={btn} onClick={() => setPh({ k: "idle" })}>
            Cancel
          </button>
        </div>
      </div>
    );
  if (ph.k === "busy") return <span className="text-small text-zinc-400">Checking with {cfg.deploys.runnerName}…</span>;
  if (ph.k === "refused")
    return (
      <div className="space-y-1">
        <pre className="text-small text-amber-200 whitespace-pre-wrap bg-amber-950/30 border border-amber-800/50 rounded p-1.5">{ph.why}</pre>
        <div className="flex gap-1.5">
          <button type="button" className={`${btn} !border-red-700 text-red-200`} onClick={() => go(ph.preview, true)}>
            Run anyway
          </button>
          <button type="button" className={btn} onClick={() => setPh({ k: "idle" })}>
            Leave it
          </button>
        </div>
      </div>
    );
  // queued: follow the run
  const r = ph.run;
  const st = r?.state ?? "queued";
  const g = glyphOf(st);
  return (
    <span className="inline-flex items-center gap-2 text-small">
      <span className={`${g.cls} ${st === "deploying" ? "animate-pulse" : ""}`}>
        {g.g} {r ? (st === "succeeded" ? "done" : st) : "queued"}
        {r?.queuePosition ? ` #${r.queuePosition}` : ""}
      </span>
      {r && (
        <button type="button" className="text-zinc-400 hover:text-zinc-200 underline" onClick={() => navigate(`/deploys/${encodeURIComponent(r.id)}`)}>
          log
        </button>
      )}
      {sessionId && (st === "succeeded" || st === "failed") && <span className="text-zinc-500">result sent to this session</span>}
    </span>
  );
}

/** One template named in chat: what it is, its last run, and what you can do with it. */
export function TemplateCard({ t, sessionId, semaphoreUrl, project }: { t: TemplateInfo; sessionId?: string | null; semaphoreUrl: string; project: number }) {
  const last = t.last ? glyphOf(t.last.status) : null;
  return (
    <div className="rounded border border-zinc-800 bg-zinc-900/50 px-2 py-1.5 text-small space-y-1">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-zinc-500">⚙</span>
        <button type="button" className="font-medium text-zinc-200 hover:underline" onClick={() => navigate(templateUrl(t))} title="history and stats">
          {t.name}
        </button>
        <span className="text-zinc-500 font-mono">{t.id ? `tpl ${t.id}` : "no id"}</span>
        {last && t.last && (
          <span className={last.cls} title={`task ${t.last.task}: ${t.last.status}`}>
            {last.g} {fmtAgo(t.last.at)}
          </span>
        )}
        {!t.runnable && <span className="text-zinc-500">{t.service ? "deploys with a push" : "Semaphore UI only"}</span>}
        <span className="ml-auto inline-flex gap-2">
          <button type="button" className="text-zinc-400 hover:text-zinc-200" title={t.playbook} onClick={() => openLink(`~/${cfg.projectsDir}/${cfg.deploys.repo}/${t.playbook}`)}>
            playbook
          </button>
          {t.id && (
            <a className="text-zinc-400 hover:text-zinc-200" href={`${semaphoreUrl}/project/${project}/templates/${t.id}`} target="_blank" rel="noreferrer">
              Semaphore ↗
            </a>
          )}
        </span>
      </div>
      <RunControl t={t} sessionId={sessionId} compact />
    </div>
  );
}

/** Cards for every template `text` names (assistant replies). */
export function TemplateCards({ text, sessionId }: { text: string; sessionId?: string | null }) {
  const cat = useCatalog();
  const found = cat ? findTemplates(text, cat.templates) : [];
  if (!cat || !found.length) return null;
  return (
    <div className="mt-1.5 space-y-1.5">
      {found.map((t) => (
        <TemplateCard key={t.name} t={t} sessionId={sessionId} semaphoreUrl={cat.semaphoreUrl} project={cat.project} />
      ))}
    </div>
  );
}

/** A card for the template a deploys-MCP call ran or was refused. */
export function ToolTemplateCard({ m, sessionId }: { m: Message; sessionId?: string | null }) {
  const cat = useCatalog();
  const t = cat ? templateOfTool(m, cat.templates) : null;
  if (!cat || !t) return null;
  return (
    <div className="ml-6 mt-1 mb-1">
      <TemplateCard t={t} sessionId={sessionId} semaphoreUrl={cat.semaphoreUrl} project={cat.project} />
    </div>
  );
}
