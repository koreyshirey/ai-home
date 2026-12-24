import { useEffect, useRef, useState } from "react";
import { isSendKey } from "./sendKey";
import type { Filters, Session, SessionTask } from "./types";
import { Chip, Sheet, toast } from "./ui";
import { openLink } from "./Markdown";
import { api, ApiError } from "./api";
import { useLive } from "./useLive";
import { navigate, STATUS_LABEL, STATUS_STYLE } from "./Tasks";

/** Editable session fields (the design notes). Derived values show dimmer until you set them. */
export function Fields({ s, filters, onPatch }: { s: Session; filters: Filters | null; onPatch: (p: Partial<Pick<Session, "name" | "repos" | "effort" | "tasks" | "tags">>) => void }) {
  // Live state of the session's tasks (the design notes): the chip shows the
  // status and opens the task in AI Home.
  const [linked, setLinked] = useState<Record<string, SessionTask>>({});
  const [tick, setTick] = useState(0);
  const [openTasks, setOpenTasks] = useState<{ ident: string; title: string }[]>([]);
  const [creating, setCreating] = useState(false);
  const taskKey = s.tasks.join(",");
  useEffect(() => {
    let off = false;
    api
      .sessionTasks(s.id)
      .then((r) => !off && setLinked(Object.fromEntries(r.tasks.map((t) => [t.ident, t]))))
      .catch(() => {});
    return () => {
      off = true;
    };
  }, [s.id, taskKey, tick]);
  useLive((e) => {
    if (e.t === "tasks" && e.idents.some((i) => s.tasks.includes(i))) setTick((n) => n + 1);
  });
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-ui">
      <Field label="effort" set={s.set_fields.includes("effort")}>
        <Pick value={s.effort ?? ""} options={filters?.efforts.map((e) => e.v) ?? []} placeholder="effort" onChange={(v) => onPatch({ effort: v })} />
      </Field>
      <Field label="repo" set={s.set_fields.includes("repos")}>
        <Chips values={s.repos} options={filters?.repos.map((r) => r.v) ?? []} onChange={(repos) => onPatch({ repos })} mono />
      </Field>
      <Field label="task" set={s.set_fields.includes("tasks")}>
        <Chips
          values={s.tasks}
          onChange={(tasks) => onPatch({ tasks: tasks.map((t) => (t.startsWith("#") ? t : "#" + t)) })}
          onOpen={(t) => navigate(`/t/${t.replace("#", "")}`)}
          decorate={(t) => {
            const x = linked[t];
            if (!x?.status) return null;
            return <span className={`rounded-full border px-1 text-[0.7rem] leading-3 ${STATUS_STYLE[x.status]}`}>{STATUS_LABEL[x.status]}</span>;
          }}
          title={(t) => (linked[t]?.title ? `${linked[t].title} (${linked[t].role})` : undefined)}
          options={openTasks.map((t) => t.ident)}
          optionLabel={(v) => openTasks.find((t) => t.ident === v)?.title}
          onAdding={() => {
            if (!openTasks.length) api.tasks({ filter: "open" }).then((r) => setOpenTasks(r.tasks.map((t) => ({ ident: t.ident, title: t.title })))).catch(() => {});
          }}
        />
        <button type="button" className="text-small text-zinc-500 hover:text-zinc-200" title="create a Vikunja task from this session, linked to it" onClick={() => setCreating(true)}>
          new task
        </button>
        {creating && <NewTask s={s} onClose={() => setCreating(false)} />}
      </Field>
      <Field label="tags" set>
        <Chips values={s.tags} options={filters?.tags.map((t) => t.v) ?? []} onChange={(tags) => onPatch({ tags })} />
      </Field>
    </div>
  );
}

function Field({ label, set, children }: { label: string; set: boolean; children: React.ReactNode }) {
  return (
    <div className={`flex items-center gap-1.5 ${set ? "" : "opacity-80"}`} title={set ? "set by you" : "derived from the transcript"}>
      <span className="text-meta uppercase tracking-wider text-zinc-500">{label}</span>
      {children}
    </div>
  );
}

function Pick({ value, options, placeholder, onChange }: { value: string; options: string[]; placeholder: string; onChange: (v: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  if (!editing)
    return (
      <Chip onClick={() => setEditing(true)} title="change">
        {value || <span className="text-zinc-500">{placeholder}</span>}
      </Chip>
    );
  const id = `dl-${placeholder}`;
  return (
    <>
      <input
        autoFocus
        list={id}
        className="inp !py-0.5 !px-2 !text-ui w-40"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          setEditing(false);
          if (draft !== value) onChange(draft);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") {
            setDraft(value);
            setEditing(false);
          }
        }}
      />
      <datalist id={id}>
        {options.map((o) => (
          <option key={o} value={o} />
        ))}
      </datalist>
    </>
  );
}

function Chips({
  values,
  options,
  onChange,
  mono,
  href,
  onOpen,
  decorate,
  title,
  optionLabel,
  onAdding,
}: {
  values: string[];
  options: string[];
  onChange: (v: string[]) => void;
  mono?: boolean;
  href?: (v: string) => string;
  onOpen?: (v: string) => void;
  decorate?: (v: string) => React.ReactNode;
  title?: (v: string) => string | undefined;
  optionLabel?: (v: string) => string | undefined;
  onAdding?: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const ref = useRef<HTMLInputElement>(null);
  const id = `dl-${mono ? "repo" : "chips"}-${options.length}`;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {values.map((v) => (
        <span key={v} title={title?.(v)} className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-small leading-4 border bg-zinc-800/70 border-zinc-700/60 text-zinc-300 ${mono ? "font-mono" : ""}`}>
          {href || onOpen ? (
            <button type="button" className="hover:underline" onClick={() => (onOpen ? onOpen(v) : openLink(href!(v)))}>
              {v}
            </button>
          ) : (
            v
          )}
          {decorate?.(v)}
          <button type="button" className="text-zinc-500 hover:text-red-300" title="remove" onClick={() => onChange(values.filter((x) => x !== v))}>
            ×
          </button>
        </span>
      ))}
      {adding ? (
        <>
          <input
            ref={ref}
            autoFocus
            list={id}
            className="inp !py-0.5 !px-2 !text-small w-28"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
              setAdding(false);
              if (draft.trim()) onChange([...values, draft.trim()]);
              setDraft("");
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              if (e.key === "Escape") {
                setDraft("");
                setAdding(false);
              }
            }}
          />
          <datalist id={id}>
            {options
              .filter((o) => !values.includes(o))
              .map((o) => (
                <option key={o} value={o} label={optionLabel?.(o)} />
              ))}
          </datalist>
        </>
      ) : (
        <button type="button" className="text-zinc-500 hover:text-zinc-200 text-body leading-4 px-1" title="add" onClick={() => (onAdding?.(), setAdding(true))}>
          +
        </button>
      )}
    </div>
  );
}

/** Create a Vikunja task from a session (the design notes), linked as created. */
function NewTask({ s, onClose }: { s: Session; onClose: () => void }) {
  const [title, setTitle] = useState(s.name ?? s.display_name ?? "");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  async function go() {
    if (!title.trim()) return;
    setBusy(true);
    try {
      const r = await api.taskCreate({ title: title.trim(), text, effort: s.effort, fromSession: s.id });
      toast(`Created ${r.ident}`, { action: { label: "open", run: () => navigate(`/t/${r.ident.slice(1)}`) } });
      onClose();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "failed", { tone: "error" });
      setBusy(false);
    }
  }
  return (
    <Sheet title="New task from this session" onClose={onClose}>
      <input autoFocus className="inp" placeholder="title" value={title} onChange={(e) => setTitle(e.target.value)} />
      <textarea className="inp resize-none" rows={4} placeholder="What needs doing, and how you will know it is done" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (isSendKey(e)) { e.preventDefault(); go(); } }} />
      <div className="text-small text-zinc-500">{s.effort ? `Labelled for ${s.effort}. ` : ""}Linked to this session; it stays open in Todo.</div>
      <div className="flex justify-end gap-2">
        <button type="button" className="tap btn text-body" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="tap btn-primary text-body" disabled={busy || !title.trim()} onClick={go}>
          {busy ? "Creating…" : "Create task"}
        </button>
      </div>
    </Sheet>
  );
}

/**
 * Over the conversation: every task this active session works on is closed
 * (the design notes). Offered, never automatic, except for a spawned session
 * that closed its own task, which the hub archives itself.
 */
export function TaskDoneBanner({ s }: { s: Session }) {
  const [tasks, setTasks] = useState<SessionTask[]>([]);
  const [tick, setTick] = useState(0);
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(`aihome.taskdone.${s.id}`) === "1");
  useEffect(() => {
    let off = false;
    api
      .sessionTasks(s.id)
      .then((r) => !off && setTasks(r.tasks))
      .catch(() => {});
    return () => {
      off = true;
    };
  }, [s.id, tick, s.tasks.join(",")]);
  useLive((e) => {
    if (e.t === "tasks" && e.idents.some((i) => s.tasks.includes(i))) setTick((n) => n + 1);
  });
  const worked = tasks.filter((t) => t.role !== "referenced");
  const done = worked.length > 0 && worked.every((t) => t.status === "completed");
  if (s.status !== "active" || !done || dismissed) return null;
  return (
    <div className="max-w-3xl mx-auto px-3 sm:px-5 pt-2">
      <div className="flex items-center gap-2 rounded border border-emerald-900/70 bg-emerald-950/30 px-3 py-2 text-ui text-emerald-200">
        <span className="flex-1">
          {worked.length === 1 ? `Task ${worked[0].ident} was closed.` : `Tasks ${worked.map((t) => t.ident).join(", ")} were closed.`} Archive this session?
        </span>
        <button
          type="button"
          className="tap btn-primary text-ui"
          onClick={() =>
            api
              .stop(s.id)
              .catch(() => {})
              .then(() => api.archive(s.id))
              .then(() => toast(`Archived “${s.display_name}”`, { action: { label: "Undo", run: () => void api.unarchive(s.id) }, ms: 6000 }))
              .catch(() => toast("archive failed", { tone: "error" }))
          }
        >
          Archive
        </button>
        <button
          type="button"
          className="tap btn text-ui"
          onClick={() => {
            localStorage.setItem(`aihome.taskdone.${s.id}`, "1");
            setDismissed(true);
          }}
        >
          Keep
        </button>
      </div>
    </div>
  );
}
