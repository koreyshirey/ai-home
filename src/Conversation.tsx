import { Fragment, useMemo, useState } from "react";
import { createContext, useContext } from "react";
import { TemplateCards, ToolTemplateCard } from "./RunControl";

/** The open session, for template cards (a run started from one reports back here). */
const SessionCtx = createContext<string | null>(null);
import type { Message } from "./types";
import { Markdown } from "./Markdown";
import { fmtTime } from "./api";
import { requestArtifact } from "./Inspector";
import { cfg, templateToolRe } from "./config";

const PRODUCES = new Set(["Write", "Edit", "MultiEdit", "Artifact", "NotebookEdit"]);

type Item =
  | { kind: "msg"; m: Message; result?: Message; images?: Message[] }
  | { kind: "subagent"; agentId: string; items: Message[] }
  | { kind: "divider"; label: string; id: number }
  | { kind: "tools"; items: { m: Message; result?: Message }[] };

/** Runs of this many tool calls or more fold into one summary line once the turn has moved on. */
const FOLD_RUN = 3;

/**
 * A run of consecutive tool calls becomes one line ("6 tool calls · Read 3,
 * Bash 2, Edit 1") once something follows it; the run still at the end of the
 * conversation stays open, so a live turn shows each step as it happens.
 */
function foldTools(items: Item[]): Item[] {
  const out: Item[] = [];
  let run: { m: Message; result?: Message }[] = [];
  const flush = (last: boolean) => {
    if (run.length >= FOLD_RUN && !last) out.push({ kind: "tools", items: run });
    else for (const r of run) out.push({ kind: "msg", ...r });
    run = [];
  };
  for (const it of items) {
    if (it.kind === "msg" && it.m.kind === "tool_use") {
      run.push({ m: it.m, result: it.result });
      continue;
    }
    flush(false);
    out.push(it);
  }
  flush(true);
  return out;
}

/** Pair tool results with their calls, fold subagent runs, drop noise. */
function build(messages: Message[]): Item[] {
  const results = new Map<string, Message>();
  for (const m of messages) if (m.kind === "tool_result" && m.tool_use_id) results.set(m.tool_use_id, m);
  const items: Item[] = [];
  let side: { agentId: string; items: Message[] } | null = null;
  // A prompt's pasted images come before its text in the transcript (same
  // uuid); they ride in that prompt's bubble instead of as rows of their own.
  let imgs: Message[] = [];
  const flushImgs = () => {
    for (const im of imgs) items.push({ kind: "msg", m: im });
    imgs = [];
  };
  for (const m of messages) {
    if (m.kind === "tool_result") continue;
    if (m.kind === "image" && !m.is_sidechain) {
      if (imgs.length && imgs[0].uuid !== m.uuid) flushImgs();
      imgs.push(m);
      continue;
    }
    if (imgs.length) {
      if (m.role === "user" && m.kind === "text" && m.uuid && m.uuid === imgs[0].uuid && !m.is_sidechain) {
        side = null;
        items.push({ kind: "msg", m, images: imgs });
        imgs = [];
        continue;
      }
      flushImgs();
    }
    if (m.is_sidechain) {
      const id = m.agent_id ?? "subagent";
      if (!side || side.agentId !== id) {
        side = { agentId: id, items: [] };
        items.push({ kind: "subagent", ...side });
      }
      side.items.push(m);
      continue;
    }
    side = null;
    if (m.kind === "compact_summary") {
      items.push({ kind: "divider", label: "Context compacted", id: m.id });
      continue;
    }
    items.push({ kind: "msg", m, result: m.kind === "tool_use" && m.tool_use_id ? results.get(m.tool_use_id) : undefined });
  }
  flushImgs();
  return foldTools(items);
}

/** "1m 12s" / "2h 05m" for the wait between a prompt and its reply. */
export function fmtDur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export function Conversation({ messages, sessionId = null }: { messages: Message[]; sessionId?: string | null }) {
  const items = useMemo(() => build(messages), [messages]);
  let lastUserTs: number | null = null;
  return (
    <SessionCtx.Provider value={sessionId}>
    <div className="max-w-3xl mx-auto px-3 sm:px-5 py-4 space-y-2">
      {items.map((it, i) => {
        if (it.kind === "divider") return <Divider key={it.id} label={it.label} />;
        if (it.kind === "subagent") return <Subagent key={`sa-${i}`} agentId={it.agentId} items={it.items} />;
        if (it.kind === "tools") return <ToolRun key={`tr-${it.items[0].m.id}`} items={it.items} />;
        // Each reply carries how long after the prompt it landed.
        const since = it.m.role === "assistant" && it.m.kind === "text" && lastUserTs && it.m.ts ? it.m.ts - lastUserTs : null;
        if (it.m.role === "user" && it.m.kind === "text") lastUserTs = it.m.ts;
        return <Row key={it.m.id} m={it.m} result={it.result} since={since} images={it.images} />;
      })}
    </div>
    </SessionCtx.Provider>
  );
}

function Divider({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-3 py-2 text-small text-zinc-500">
      <div className="flex-1 border-t border-dashed border-zinc-800" />
      {label}
      <div className="flex-1 border-t border-dashed border-zinc-800" />
    </div>
  );
}

function Row({ m, result, since, images }: { m: Message; result?: Message; since?: number | null; images?: Message[] }) {
  if (m.role === "user" && m.kind === "text") return <UserBubble m={m} images={images} />;
  if (m.kind === "command") return <Command m={m} />;
  if (m.kind === "image") return <UserBubble m={{ ...m, text: "" }} images={[m]} />;
  if (m.kind === "tool_use") return <ToolRow m={m} result={result} />;
  if (m.role === "assistant" && m.kind === "text") {
    return (
      <div className="group relative pl-1 pr-1">
        <Markdown text={m.text} />
        <ReplyCards text={m.text} />
        <Stamp m={m} since={since} />
      </div>
    );
  }
  return null;
}

function ReplyCards({ text }: { text: string }) {
  return <TemplateCards text={text} sessionId={useContext(SessionCtx)} />;
}

function ToolCard({ m }: { m: Message }) {
  const sid = useContext(SessionCtx);
  return templateToolRe()?.test(m.tool_name ?? "") ? <ToolTemplateCard m={m} sessionId={sid} /> : null;
}

/** Visible on every reply: when it landed and how long after the prompt. */
function Stamp({ m, since }: { m: Message; since?: number | null }) {
  if (!m.ts) return null;
  return (
    <div className="mt-1 text-meta text-zinc-500 text-right tabular-nums" title={new Date(m.ts).toLocaleString("en-US", { timeZone: cfg.timeZone })}>
      {fmtTime(m.ts)}
      {since != null && since > 0 && <span> · after {fmtDur(since)}</span>}
    </div>
  );
}

/** Thumbnails of what a prompt attached: indexed images by artifact, a pending send by its preview. */
function Attachments({ images, local }: { images?: Message[]; local?: Message["local"] }) {
  const pics: { key: string; src: string; aid?: number }[] = [];
  for (const im of images ?? []) if (im.image_id) pics.push({ key: `i${im.id}`, src: `/api/artifacts/${im.image_id}/image`, aid: im.image_id });
  local?.images.forEach((src, i) => pics.push({ key: `l${i}`, src }));
  const missing = (images ?? []).filter((im) => !im.image_id).length;
  const files = local?.files ?? [];
  if (!pics.length && !missing && !files.length) return null;
  return (
    <div className="flex flex-wrap justify-end gap-1.5 mb-1.5">
      {pics.map((p) =>
        p.aid ? (
          <button key={p.key} type="button" onClick={() => requestArtifact({ aid: p.aid })} className="block" title="Open in the inspector">
            <img src={p.src} alt="attached image" loading="lazy" className="max-h-48 max-w-full rounded-lg border border-amber-500/20 object-contain" />
          </button>
        ) : (
          <img key={p.key} src={p.src} alt="attached image" className="max-h-48 max-w-full rounded-lg border border-amber-500/20 object-contain opacity-80" />
        ),
      )}
      {missing > 0 && <span className="text-small text-amber-200/60">📎 {missing > 1 ? `${missing} images` : "image"}</span>}
      {files.map((f) => (
        <span key={f} className="text-small text-amber-200/70">📎 {f}</span>
      ))}
    </div>
  );
}

function UserBubble({ m, images }: { m: Message; images?: Message[] }) {
  // "(see attachments)" is the agent's stand-in for an image-only send.
  const text = (images?.length || m.local) && m.text.trim() === "(see attachments)" ? "" : m.text;
  const long = text.length > 1200;
  const [open, setOpen] = useState(!long);
  return (
    <div className="flex justify-end pt-3">
      <div className="min-w-0 max-w-[92%] sm:max-w-[80%] rounded-2xl rounded-br-md bg-amber-500/10 border border-amber-500/20 px-3.5 py-2">
        <Attachments images={images} local={m.local} />
        {text && <Markdown text={open ? text : text.slice(0, 1200) + "…"} className="text-amber-50" />}
        {long && (
          <button type="button" className="text-small text-amber-300/80 mt-1" onClick={() => setOpen((v) => !v)}>
            {open ? "show less" : "show all"}
          </button>
        )}
        {m.ts ? <div className="text-meta text-amber-200/50 text-right mt-0.5 tabular-nums">{fmtTime(m.ts)}</div> : null}
      </div>
    </div>
  );
}

function Command({ m }: { m: Message }) {
  const name = m.text.match(/<command-name>([^<]*)<\/command-name>/)?.[1] ?? "";
  const args = m.text.match(/<command-args>([^<]*)<\/command-args>/)?.[1] ?? "";
  if (!name) return null;
  return (
    <div className="flex justify-end pt-2">
      <span className="font-mono text-ui text-zinc-400 bg-zinc-800/60 border border-zinc-700/60 rounded-md px-2 py-0.5">
        {name} {args}
      </span>
    </div>
  );
}

const TOOL_ICON: Record<string, string> = {
  Bash: "$",
  Read: "📄",
  Write: "✎",
  Edit: "✎",
  MultiEdit: "✎",
  Glob: "🔍",
  Grep: "🔍",
  Agent: "⤷",
  Task: "⤷",
  WebFetch: "🌐",
  WebSearch: "🌐",
  Skill: "/",
  AskUserQuestion: "?",
  ExitPlanMode: "▣",
};

function toolIcon(name: string) {
  if (name.startsWith("mcp__")) return "⚙";
  return TOOL_ICON[name] ?? "•";
}

function shortTool(name: string) {
  const m = name.match(/^mcp__(.+?)__(.+)$/);
  return m ? `${m[1]} · ${m[2]}` : name;
}

function ToolRun({ items }: { items: { m: Message; result?: Message }[] }) {
  const [open, setOpen] = useState(false);
  const counts = new Map<string, number>();
  for (const { m } of items) {
    const n = shortTool(m.tool_name ?? "tool").split(" · ")[0];
    counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  const errors = items.filter((r) => r.result?.is_error).length;
  const made = items.filter((r) => PRODUCES.has(r.m.tool_name ?? "") && !r.result?.is_error).length;
  const parts = [...counts].sort((a, b) => b[1] - a[1]).map(([n, c]) => (c > 1 ? `${n} ${c}` : n));
  return (
    <div className="pl-1">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="w-full text-left flex items-center gap-2 py-0.5 text-ui text-zinc-400 hover:text-zinc-200">
        <span className="w-4 text-center shrink-0 text-zinc-500">{open ? "▾" : "▸"}</span>
        <span className="font-medium text-zinc-300 shrink-0">{items.length} tool calls</span>
        <span className="truncate text-zinc-500 flex-1">{parts.join(", ")}</span>
        {made > 0 && <span className="text-amber-300/70 shrink-0">{made} edit{made > 1 ? "s" : ""}</span>}
        {errors > 0 && <span className="text-red-400 shrink-0">{errors} error{errors > 1 ? "s" : ""}</span>}
      </button>
      {open && (
        <div className="border-l border-zinc-800 ml-2 pl-1">
          {items.map((r) => (
            <ToolRow key={r.m.id} m={r.m} result={r.result} />
          ))}
        </div>
      )}
      {/* Folded: a template call keeps its card in view. */}
      {!open && items.map((r) => <ToolCard key={`c${r.m.id}`} m={r.m} />)}
    </div>
  );
}

function ToolRow({ m, result }: { m: Message; result?: Message }) {
  const [open, setOpen] = useState(false);
  const name = m.tool_name ?? "tool";
  const failed = !!result?.is_error;
  return (
    <div className="pl-1">
      {/* Two sibling buttons (expand, view): a button inside a button is invalid and unreachable by keyboard. */}
      <div className="flex items-start gap-2">
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="min-w-0 flex-1 text-left flex items-start gap-2 py-0.5 text-ui text-zinc-400 hover:text-zinc-200">
          <span className="w-4 text-center shrink-0 text-zinc-500">{toolIcon(name)}</span>
          <span className="font-medium text-zinc-300 shrink-0">{shortTool(name)}</span>
          <span className="truncate font-mono text-zinc-500 flex-1">{m.tool_summary}</span>
          {failed && <span className="text-red-400 shrink-0">error</span>}
          {!result && <span className="text-zinc-600 shrink-0">no result</span>}
        </button>
        {PRODUCES.has(name) && !failed && (
          <button
            type="button"
            className="shrink-0 py-0.5 text-ui text-amber-300/80 hover:text-amber-200 [@media(pointer:coarse)]:px-2 [@media(pointer:coarse)]:-my-1.5 [@media(pointer:coarse)]:py-2"
            title="view in the artifact pane"
            onClick={() => {
              let path: string | null = null;
              try {
                path = m.tool_input ? (JSON.parse(m.tool_input).file_path ?? null) : null;
              } catch {}
              requestArtifact({ uuid: m.uuid, path });
              window.dispatchEvent(new CustomEvent("aihome:inspector", { detail: { open: true } }));
            }}
          >
            view
          </button>
        )}
      </div>
      {open && (
        <div className="ml-6 mb-2 space-y-1.5">
          <ToolInput m={m} />
          {result && (
            <pre className={`text-ui leading-5 max-h-80 overflow-auto scroll-thin rounded-md border px-3 py-2 whitespace-pre-wrap break-words ${failed ? "border-red-900/60 bg-red-950/30 text-red-200" : "border-zinc-800 bg-zinc-900/70 text-zinc-300"}`}>
              {result.text || <span className="text-zinc-600">(empty)</span>}
              {result.truncated ? <div className="text-zinc-500 mt-1">… truncated in the index; the full output is in the transcript.</div> : null}
            </pre>
          )}
        </div>
      )}
      <ToolCard m={m} />
    </div>
  );
}

function ToolInput({ m }: { m: Message }) {
  let input: Record<string, unknown> = {};
  try {
    input = m.tool_input ? JSON.parse(m.tool_input) : {};
  } catch {
    return <pre className="text-ui text-zinc-400 whitespace-pre-wrap">{m.tool_input}</pre>;
  }
  const name = m.tool_name ?? "";
  if (name === "Bash" && typeof input.command === "string") {
    return <pre className="text-ui leading-5 rounded-md border border-zinc-800 bg-black/40 text-emerald-200 px-3 py-2 whitespace-pre-wrap break-words">{input.command}</pre>;
  }
  if ((name === "Write" || name === "Edit" || name === "MultiEdit") && typeof input.file_path === "string") {
    return (
      <div className="text-ui rounded-md border border-zinc-800 bg-zinc-900/70">
        <div className="px-3 py-1 font-mono text-zinc-400 border-b border-zinc-800">{input.file_path}</div>
        {name === "Write" && typeof input.content === "string" && <pre className="px-3 py-2 max-h-80 overflow-auto scroll-thin whitespace-pre-wrap break-words text-zinc-300">{input.content}</pre>}
        {name === "Edit" && (
          <div className="px-3 py-2 space-y-1">
            <pre className="whitespace-pre-wrap break-words text-red-300/90 bg-red-950/20 rounded px-2 py-1">− {String(input.old_string ?? "")}</pre>
            <pre className="whitespace-pre-wrap break-words text-emerald-300/90 bg-emerald-950/20 rounded px-2 py-1">+ {String(input.new_string ?? "")}</pre>
          </div>
        )}
        {name === "MultiEdit" && Array.isArray(input.edits) && (
          <div className="px-3 py-2 space-y-2">
            {(input.edits as { old_string?: string; new_string?: string }[]).map((e, i) => (
              <Fragment key={i}>
                <pre className="whitespace-pre-wrap break-words text-red-300/90 bg-red-950/20 rounded px-2 py-1">− {e.old_string}</pre>
                <pre className="whitespace-pre-wrap break-words text-emerald-300/90 bg-emerald-950/20 rounded px-2 py-1">+ {e.new_string}</pre>
              </Fragment>
            ))}
          </div>
        )}
      </div>
    );
  }
  return <pre className="text-ui leading-5 rounded-md border border-zinc-800 bg-zinc-900/70 text-zinc-300 px-3 py-2 max-h-80 overflow-auto scroll-thin whitespace-pre-wrap break-words">{JSON.stringify(input, null, 2)}</pre>;
}

function Subagent({ agentId, items }: { agentId: string; items: Message[] }) {
  const [open, setOpen] = useState(false);
  const tools = items.filter((m) => m.kind === "tool_use").length;
  const last = [...items].reverse().find((m) => m.role === "assistant" && m.kind === "text");
  return (
    <div className="ml-1 border-l-2 border-zinc-800 pl-3 my-1">
      <button type="button" onClick={() => setOpen((v) => !v)} className="text-ui text-zinc-400 hover:text-zinc-200">
        ⤷ subagent <span className="font-mono text-zinc-500">{agentId.slice(0, 8)}</span> · {items.length} steps, {tools} tool calls {open ? "▾" : "▸"}
      </button>
      {!open && last && <div className="text-ui text-zinc-500 line-clamp-2 mt-0.5">{last.text}</div>}
      {open && (
        <div className="space-y-1 mt-1">
          {items.map((m) => (
            <Row key={m.id} m={m} />
          ))}
        </div>
      )}
    </div>
  );
}
