import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { SchedulesView } from "./types";
import { Chip, toast } from "./ui";
import { cfg, ownerLabel } from "./config";
import { DAYS, IDENTITY_HELP, IDENTITY_LABEL, RESTRICTABLE, activeRules, validate, windowLabel, type Policy, type Rule } from "./schedulePolicy";

// /deploys/schedules (#559): the deploys repo's schedule policy at main
// (config schedules.path), the rules that keep agents (never the owner) off
// templates during set hours. Saving sends the whole policy to the deploy
// host's runner, which validates it, commits it and pushes it to the deploys
// repo's main; a slow pre-receive lint there is why it polls.

const blankRule = (n: number): Rule => ({ id: `rule-${n}`, why: "", who: ["claude", "unattended", "push"], templates: ["*"], from: "21:00", to: "08:00" });

export function Schedules({ onClose }: { onClose: () => void }) {
  const [view, setView] = useState<SchedulesView | null>(null);
  const [err, setErr] = useState("");
  const [draft, setDraft] = useState<Policy | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState<{ rid: string; since: number } | null>(null);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [, setTick] = useState(0);
  const load = useRef(() => {});
  load.current = () => {
    api
      .schedules()
      .then((v) => {
        setView(v);
        setErr("");
        setDraft((d) => d ?? (v.policy ? structuredClone(v.policy) : null));
      })
      .catch((e) => setErr(e.message));
  };
  useEffect(() => {
    load.current();
    // "in force now" moves with the clock
    const t = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (!saving) return;
    const t = setInterval(() => {
      api
        .scheduleSave(saving.rid)
        .then((s) => {
          if (s.state !== "done" || !s.result) return;
          setSaving(null);
          setResult(s.result);
          if (s.result.ok) {
            toast(`Schedules saved${s.result.sha ? ` (${s.result.sha.slice(0, 8)})` : ""}`);
            setNote("");
            setDraft(null);
            setEditing(null);
            setTimeout(() => load.current(), 500);
          }
        })
        .catch(() => {});
    }, 3000);
    return () => clearInterval(t);
  }, [saving]);

  const saved = view?.policy ?? null;
  const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(saved);
  const problems = draft ? validate(draft) : [];
  const live = new Set((draft ? activeRules(draft) : []).map((r) => r.id));

  function setRule(i: number, r: Rule) {
    if (!draft) return;
    const rules = draft.rules.slice();
    rules[i] = r;
    setDraft({ ...draft, rules });
  }
  function remove(i: number) {
    if (!draft) return;
    setDraft({ ...draft, rules: draft.rules.filter((_, j) => j !== i) });
    setEditing(null);
  }
  function add() {
    const base = draft ?? { timezone: cfg.timeZone, rules: [] };
    let n = base.rules.length + 1;
    while (base.rules.some((r) => r.id === `rule-${n}`)) n++;
    setDraft({ ...base, rules: [...base.rules, blankRule(n)] });
    setEditing(base.rules.length);
  }
  async function save() {
    if (!draft || !view || problems.length) return;
    setResult(null);
    try {
      const r = await api.saveSchedules({ policy: draft, base: view.base, note: note.trim() });
      if (!r.ok || !r.request) setResult({ ok: false, message: r.message ?? "refused" });
      else setSaving({ rid: r.request, since: Date.now() });
    } catch (e) {
      setResult({ ok: false, message: (e as Error).message });
    }
  }

  return (
    <div className="h-full flex flex-col min-h-0">
      <div className="border-b border-zinc-800/80 px-3 sm:px-4 py-2">
        <div className="flex items-start gap-2">
          <button type="button" className="text-zinc-400 hover:text-zinc-100 md:hidden tap !min-w-0" onClick={onClose}>
            ←
          </button>
          <div className="min-w-0 flex-1">
            <div className="font-medium text-title">Schedules</div>
            <div className="text-small text-zinc-500 mt-0.5">
              When agents may not run templates. You are never restricted: a Run from here or the Semaphore UI always goes, and a held push has Release now.
            </div>
          </div>
          <button type="button" className="text-zinc-400 hover:text-zinc-100 hidden md:block" onClick={onClose} title="close">
            ×
          </button>
        </div>
      </div>
      <div className="flex-1 overflow-y-auto scroll-thin">
        {err && <div className="px-3 sm:px-4 py-2 text-small text-red-300">{err}</div>}
        {view?.error && <div className="px-3 sm:px-4 py-2 text-small text-amber-300">{view.error}{view.error.includes("is not on ") ? "" : ` — ${cfg.deploys.runnerName} fails closed: every agent deploy is held until this is fixed.`}</div>}
        {!view && !err && <div className="p-3 text-ui text-zinc-500">Loading…</div>}
        {draft && (
          <ul className="divide-y divide-zinc-800/60">
            {draft.rules.length === 0 && <li className="px-3 sm:px-4 py-3 text-ui text-zinc-500">No rules: agents may run anything at any hour (the deploy host&apos;s other preflight checks still apply).</li>}
            {draft.rules.map((r, i) => (
              <li key={i} className="px-3 sm:px-4 py-2">
                {editing === i ? (
                  <RuleEditor rule={r} tz={draft.timezone ?? cfg.timeZone} templates={view?.templates ?? []} services={view?.services ?? []} onChange={(x) => setRule(i, x)} onDone={() => setEditing(null)} onDelete={() => remove(i)} />
                ) : (
                  <button type="button" className="w-full text-left space-y-0.5" onClick={() => setEditing(i)}>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium text-ui">{r.id || "(no id)"}</span>
                      <span className="font-mono text-small text-zinc-300">{safeWindow(r)}</span>
                      {live.has(r.id) && <span className="text-small rounded bg-sky-500/15 text-sky-300 px-1.5">in force now</span>}
                    </div>
                    {r.why && <div className="text-small text-zinc-400">{r.why}</div>}
                    <div className="text-small text-zinc-500">
                      {(r.who ?? []).map((w) => IDENTITY_LABEL[w] ?? w).join(", ")} · {(r.templates ?? []).includes("*") ? "every template" : (r.templates ?? []).join(", ") || "no templates yet"}
                    </div>
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {view && (
          <div className="px-3 sm:px-4 py-3 space-y-2 border-t border-zinc-800/60">
            <button type="button" className="btn" onClick={add}>
              + Add rule
            </button>
            {problems.length > 0 && (
              <ul className="text-small text-red-300 space-y-0.5">
                {problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            )}
            {dirty && (
              <div className="space-y-1.5">
                <input className="inp" placeholder="what changed (commit note)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={120} />
                <div className="flex items-center gap-2">
                  <button type="button" className="btn-primary" disabled={!!saving || problems.length > 0} onClick={save}>
                    {saving ? "Saving…" : "Save"}
                  </button>
                  <button type="button" className="btn" disabled={!!saving} onClick={() => { setDraft(saved ? structuredClone(saved) : null); setEditing(null); setResult(null); }}>
                    Discard
                  </button>
                </div>
                <p className="text-small text-zinc-500">Saving commits the policy to {cfg.deploys.repo} main as you and pushes it; the repo&apos;s checks may take a few minutes. {cfg.deploys.runnerName} applies it as soon as the push lands.</p>
              </div>
            )}
            {saving && <div className="text-small text-amber-300">Pushing to {cfg.deploys.repo} main ({Math.round((Date.now() - saving.since) / 1000)} s; the checks may take a few minutes)…</div>}
            {result && !result.ok && <pre className="text-small text-red-300 whitespace-pre-wrap break-words">{result.message}</pre>}
            {result?.ok && <div className="text-small text-emerald-300">{result.message}</div>}
            <IdentityKey />
          </div>
        )}
      </div>
    </div>
  );
}

function safeWindow(r: Rule) {
  try {
    return windowLabel(r);
  } catch {
    return "(bad time)";
  }
}

function IdentityKey() {
  return (
    <details className="text-small text-zinc-500">
      <summary className="cursor-pointer hover:text-zinc-300">who is who</summary>
      <ul className="mt-1 space-y-0.5">
        <li>
          <span className="text-zinc-300">{ownerLabel()}</span>: never restricted (the Semaphore UI, or AI Home under your login)
        </li>
        {RESTRICTABLE.map((w) => (
          <li key={w}>
            <span className="text-zinc-300">{IDENTITY_LABEL[w]}</span>: {IDENTITY_HELP[w]}
          </li>
        ))}
      </ul>
    </details>
  );
}

function RuleEditor({ rule, tz, templates, services, onChange, onDone, onDelete }: { rule: Rule; tz: string; templates: string[]; services: string[]; onChange: (r: Rule) => void; onDone: () => void; onDelete: () => void }) {
  const [glob, setGlob] = useState("");
  const [filter, setFilter] = useState("");
  const all = (rule.templates ?? []).includes("*");
  const days = rule.days?.length ? rule.days : [...DAYS];
  const toggle = <T,>(list: T[], x: T) => (list.includes(x) ? list.filter((y) => y !== x) : [...list, x]);
  const setTemplates = (t: string[]) => onChange({ ...rule, templates: t });
  const pick = (list: string[]) => list.filter((t) => !(rule.templates ?? []).includes(t) && (!filter || t.includes(filter.toLowerCase())));
  const shownTpl = pick(templates);
  const shownSvc = pick(services);
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1.5 items-center text-ui">
        <label className="text-zinc-500 text-small">id</label>
        <input className="inp" value={rule.id} onChange={(e) => onChange({ ...rule, id: e.target.value.replace(/\s+/g, "-") })} />
        <label className="text-zinc-500 text-small">why</label>
        <input className="inp" placeholder="shown when it refuses" value={rule.why ?? ""} onChange={(e) => onChange({ ...rule, why: e.target.value })} />
        <label className="text-zinc-500 text-small">from</label>
        <div className="flex items-center gap-2">
          <input className="inp !w-36" type="time" value={rule.from} onChange={(e) => onChange({ ...rule, from: e.target.value })} />
          <span className="text-small text-zinc-500">to</span>
          <input className="inp !w-36" type="time" value={rule.to} onChange={(e) => onChange({ ...rule, to: e.target.value })} />
        </div>
      </div>
      <div className="text-small text-zinc-500">{tz}. A window past midnight belongs to the day it starts.</div>
      <div className="flex flex-wrap gap-1">
        {DAYS.map((d) => (
          <Chip key={d} active={days.includes(d)} onClick={() => { const next = toggle(days, d); onChange({ ...rule, days: next.length === 7 ? undefined : DAYS.filter((x) => next.includes(x)) }); }}>
            {d}
          </Chip>
        ))}
      </div>
      <div className="space-y-1">
        <div className="text-small text-zinc-500">Restricts</div>
        {RESTRICTABLE.map((w) => (
          <label key={w} className="flex items-start gap-2 text-ui cursor-pointer">
            <input type="checkbox" className="mt-1" checked={(rule.who ?? []).includes(w)} onChange={() => onChange({ ...rule, who: toggle(rule.who ?? [], w) })} />
            <span>
              {IDENTITY_LABEL[w]} <span className="text-small text-zinc-500">— {IDENTITY_HELP[w]}</span>
            </span>
          </label>
        ))}
        <div className="text-small text-zinc-500">{ownerLabel()} {cfg.owner ? "is" : "are"} never restricted.</div>
      </div>
      <div className="space-y-1">
        <div className="text-small text-zinc-500">Templates</div>
        <label className="flex items-center gap-2 text-ui cursor-pointer">
          <input type="checkbox" checked={all} onChange={() => setTemplates(all ? [] : ["*"])} />
          every template and service (*)
        </label>
        {!all && (
          <>
            <div className="flex flex-wrap gap-1">
              {(rule.templates ?? []).map((t) => (
                <Chip key={t} active onClick={() => setTemplates((rule.templates ?? []).filter((x) => x !== t))} title="remove">
                  {t} ×
                </Chip>
              ))}
            </div>
            <div className="flex gap-2">
              <input className="inp" placeholder="glob, e.g. setup-* or frigate" value={glob} onChange={(e) => setGlob(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && glob.trim()) { setTemplates([...(rule.templates ?? []), glob.trim()]); setGlob(""); } }} />
              <button type="button" className="btn shrink-0" disabled={!glob.trim()} onClick={() => { setTemplates([...(rule.templates ?? []), glob.trim()]); setGlob(""); }}>
                Add
              </button>
            </div>
            <input className="inp" type="search" placeholder="filter…" value={filter} onChange={(e) => setFilter(e.target.value)} />
            <div className="max-h-56 overflow-y-auto scroll-thin space-y-1.5">
              {shownSvc.length > 0 && (
                <>
                  <div className="text-small text-zinc-500">Services: a push, stack_deploy or restart of it</div>
                  <div className="flex flex-wrap gap-1">
                    {shownSvc.map((t) => (
                      <Chip key={`s:${t}`} onClick={() => setTemplates([...(rule.templates ?? []), t])}>
                        {t}
                      </Chip>
                    ))}
                  </div>
                </>
              )}
              {shownTpl.length > 0 && (
                <>
                  <div className="text-small text-zinc-500">Templates: semaphore_run, Run…, a Dkron job</div>
                  <div className="flex flex-wrap gap-1">
                    {shownTpl.map((t) => (
                      <Chip key={`t:${t}`} onClick={() => setTemplates([...(rule.templates ?? []), t])}>
                        {t}
                      </Chip>
                    ))}
                  </div>
                </>
              )}
            </div>
          </>
        )}
      </div>
      <div className="flex gap-2 pt-1">
        <button type="button" className="btn" onClick={onDone}>
          Done
        </button>
        <button type="button" className="btn !text-red-300 ml-auto" onClick={onDelete}>
          Delete rule
        </button>
      </div>
    </div>
  );
}
