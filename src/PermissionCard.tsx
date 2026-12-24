import { useState } from "react";
import type { PermRequest } from "./live";
import { Markdown } from "./Markdown";
import { summarize } from "./useSessionLive";
import { cfg } from "./config";

export type PermAnswer = { behavior: "allow"; updatedInput?: Record<string, unknown>; always?: boolean } | { behavior: "deny"; message: string };

export function PermissionCard({ req, onAnswer }: { req: PermRequest; onAnswer: (a: PermAnswer) => Promise<void> | void }) {
  if (req.toolName === "AskUserQuestion") return <QuestionCard req={req} onAnswer={onAnswer} />;
  if (req.toolName === "ExitPlanMode") return <PlanCard req={req} onAnswer={onAnswer} />;
  return <ToolCard req={req} onAnswer={onAnswer} />;
}

function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="max-w-3xl mx-auto px-3 sm:px-5 pb-3">
      <div className="rounded-xl border border-amber-500/40 bg-amber-500/5 p-3 space-y-2">
        <div className="text-small uppercase tracking-wider text-amber-300/90">{title}</div>
        {children}
      </div>
    </div>
  );
}

function ToolCard({ req, onAnswer }: { req: PermRequest; onAnswer: (a: PermAnswer) => Promise<void> | void }) {
  const [denying, setDenying] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const name = req.toolName;
  const input = req.input ?? {};
  const canAlways = Array.isArray(req.ctx.suggestions) && req.ctx.suggestions.length > 0;
  const go = async (a: PermAnswer) => {
    setBusy(true);
    try {
      await onAnswer(a);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell title={req.ctx.title || `Allow ${req.ctx.displayName || name}?`}>
      {req.ctx.description && <div className="text-ui text-zinc-300">{req.ctx.description}</div>}
      {name === "Bash" && typeof input.command === "string" ? (
        <pre className="text-ui leading-5 rounded-md border border-zinc-800 bg-black/40 text-emerald-200 px-3 py-2 whitespace-pre-wrap break-words max-h-60 overflow-auto scroll-thin">{input.command}</pre>
      ) : (name === "Write" || name === "Edit" || name === "MultiEdit") && typeof input.file_path === "string" ? (
        <div className="text-ui">
          <span className="text-zinc-400">{name}</span> <span className="font-mono">{input.file_path}</span>
          {name === "Edit" && (
            <div className="mt-1 space-y-1">
              <pre className="whitespace-pre-wrap break-words text-red-300/90 bg-red-950/20 rounded px-2 py-1 max-h-40 overflow-auto">− {String(input.old_string ?? "")}</pre>
              <pre className="whitespace-pre-wrap break-words text-emerald-300/90 bg-emerald-950/20 rounded px-2 py-1 max-h-40 overflow-auto">+ {String(input.new_string ?? "")}</pre>
            </div>
          )}
          {name === "Write" && typeof input.content === "string" && <pre className="mt-1 whitespace-pre-wrap break-words text-zinc-300 bg-zinc-900/70 rounded px-2 py-1 max-h-60 overflow-auto scroll-thin">{input.content}</pre>}
        </div>
      ) : (
        <div className="text-ui">
          <span className="font-medium">{name}</span> <span className="font-mono text-zinc-400 break-all">{summarize(name, input)}</span>
        </div>
      )}
      {req.ctx.decisionReason && <div className="text-small text-zinc-500">{req.ctx.decisionReason}</div>}
      {req.ctx.blockedPath && (
        <div className="text-small text-zinc-500">
          outside allowed directories: <span className="font-mono">{req.ctx.blockedPath}</span>
        </div>
      )}
      {denying ? (
        <div className="flex gap-2">
          <input autoFocus className="inp !py-1 text-ui" placeholder="why not? (sent to Claude)" value={reason} onChange={(e) => setReason(e.target.value)} onKeyDown={(e) => e.key === "Enter" && go({ behavior: "deny", message: reason || "Denied" })} />
          <button type="button" className="tap btn !py-1 text-ui border-red-900/60 text-red-200" disabled={busy} onClick={() => go({ behavior: "deny", message: reason || "Denied" })}>
            Deny
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="tap btn-primary !py-1 text-ui px-4" disabled={busy} onClick={() => go({ behavior: "allow" })}>
            Allow
          </button>
          {canAlways && (
            <button type="button" className="tap btn !py-1 text-ui" disabled={busy} onClick={() => go({ behavior: "allow", always: true })} title="Adds the suggested permission rule so this doesn't ask again">
              Allow always
            </button>
          )}
          <button type="button" className="tap btn !py-1 text-ui border-red-900/60 text-red-200 ml-auto" disabled={busy} onClick={() => setDenying(true)}>
            Deny…
          </button>
        </div>
      )}
    </Shell>
  );
}

interface Q {
  question: string;
  header?: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
}

function QuestionCard({ req, onAnswer }: { req: PermRequest; onAnswer: (a: PermAnswer) => Promise<void> | void }) {
  const qs = (Array.isArray(req.input.questions) ? req.input.questions : []) as Q[];
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const toggle = (q: Q, label: string) =>
    setAnswers((a) => {
      const cur = a[q.question] ?? [];
      if (q.multiSelect) return { ...a, [q.question]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label] };
      return { ...a, [q.question]: [label] };
    });
  const complete = qs.every((q) => (answers[q.question]?.length ?? 0) > 0 || (other[q.question] ?? "").trim());
  async function submit() {
    setBusy(true);
    try {
      const out: Record<string, string> = {};
      for (const q of qs) {
        const picked = answers[q.question] ?? [];
        const o = (other[q.question] ?? "").trim();
        out[q.question] = [...picked, ...(o ? [o] : [])].join(", ");
      }
      await onAnswer({ behavior: "allow", updatedInput: { ...req.input, answers: out } });
    } finally {
      setBusy(false);
    }
  }
  return (
    <Shell title="Claude has a question">
      {qs.map((q) => (
        <div key={q.question} className="space-y-1.5">
          {q.header && <div className="text-meta uppercase tracking-wider text-zinc-500">{q.header}</div>}
          <div className="text-body">{q.question}</div>
          <div className="flex flex-wrap gap-1.5">
            {(q.options ?? []).map((o) => {
              const on = (answers[q.question] ?? []).includes(o.label);
              return (
                <button key={o.label} type="button" onClick={() => toggle(q, o.label)} title={o.description} aria-pressed={on} className={`rounded-md border px-2.5 py-1 text-ui text-left [@media(pointer:coarse)]:py-2 ${on ? "border-amber-500/60 bg-amber-500/20 text-amber-100" : "border-zinc-700 bg-zinc-900 text-zinc-200 hover:border-zinc-500"}`}>
                  <div>{o.label}</div>
                  {o.description && <div className="text-meta text-zinc-500 max-w-[260px]">{o.description}</div>}
                </button>
              );
            })}
          </div>
          <input className="inp !py-1 text-ui" placeholder="Other…" value={other[q.question] ?? ""} onChange={(e) => setOther({ ...other, [q.question]: e.target.value })} />
        </div>
      ))}
      <div className="flex gap-2">
        <button type="button" className="tap btn-primary !py-1 text-ui px-4" disabled={busy || !complete} onClick={submit}>
          Answer
        </button>
        <button type="button" className="tap btn !py-1 text-ui" disabled={busy} onClick={() => onAnswer({ behavior: "deny", message: `${cfg.owner || "The user"} skipped the question; use your judgment.` })}>
          Skip
        </button>
      </div>
    </Shell>
  );
}

function PlanCard({ req, onAnswer }: { req: PermRequest; onAnswer: (a: PermAnswer) => Promise<void> | void }) {
  const [revising, setRevising] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const plan = typeof req.input.plan === "string" ? req.input.plan : "";
  return (
    <Shell title="Plan ready for approval">
      <div className="max-h-[50vh] overflow-auto scroll-thin rounded-md border border-zinc-800 bg-zinc-900/60 p-3">
        <Markdown text={plan || "_(empty plan)_"} />
      </div>
      {revising ? (
        <div className="flex gap-2">
          <input autoFocus className="inp !py-1 text-ui" placeholder="what to change" value={note} onChange={(e) => setNote(e.target.value)} />
          <button
            type="button"
            className="tap btn !py-1 text-ui"
            disabled={busy || !note.trim()}
            onClick={async () => {
              setBusy(true);
              await onAnswer({ behavior: "deny", message: note.trim() });
              setBusy(false);
            }}
          >
            Send revision
          </button>
        </div>
      ) : (
        <div className="flex gap-2">
          <button
            type="button"
            className="tap btn-primary !py-1 text-ui px-4"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await onAnswer({ behavior: "allow" });
              setBusy(false);
            }}
          >
            Approve
          </button>
          <button type="button" className="tap btn !py-1 text-ui" disabled={busy} onClick={() => setRevising(true)}>
            Revise…
          </button>
        </div>
      )}
    </Shell>
  );
}
