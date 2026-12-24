// Live view of one hosted session: its host state, the pending permission
// request, the text currently streaming, and message-level events that the
// transcript index has not caught up with yet (deduped by uuid once it has).
import { useCallback, useEffect, useReducer } from "react";
import { live, type LiveEvent, type ModelInfo, type PermRequest } from "./live";
import type { Message } from "./types";

export interface StreamPartial {
  text: string;
  tool: string | null;
}

export interface SessionLive {
  state: string;
  machine: string | null;
  model: string | null;
  mode: string | null;
  slash: string[];
  models: ModelInfo[];
  pending: PermRequest | null;
  error: string | null;
  partial: StreamPartial;
  /** What Claude is doing right now, for the activity signal: thinking, writing, calling X, running X… */
  phase: string | null;
  ephemeral: Message[];
  lastResult: { subtype?: string; total_cost_usd?: number; num_turns?: number } | null;
  seq: number;
}

const initial: SessionLive = { state: "stopped", machine: null, model: null, mode: null, slash: [], models: [], pending: null, error: null, partial: { text: "", tool: null }, phase: null, ephemeral: [], lastResult: null, seq: 0 };

function shortTool(name: string) {
  const m = name.match(/^mcp__(.+?)__(.+)$/);
  return m ? `${m[1]} · ${m[2]}` : name;
}

let nextId = -1;

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text: unknown }).text ?? "") : "")).join("\n");
  return "";
}

export function summarize(name: string, input: Record<string, unknown>): string {
  const p = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  switch (name) {
    case "Bash":
      return (p("description") ? p("description") + " — " : "") + p("command").slice(0, 300);
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return p("file_path") || p("notebook_path");
    case "Glob":
    case "Grep":
      return [p("pattern"), p("path")].filter(Boolean).join(" in ");
    case "WebFetch":
    case "WebSearch":
      return p("url") || p("query");
    case "Agent":
    case "Task":
      return p("description") || p("prompt").slice(0, 200);
    case "Skill":
      return "/" + p("skill") + (p("args") ? " " + p("args") : "");
    default: {
      const s = JSON.stringify(input);
      return s.length > 200 ? s.slice(0, 200) + "…" : s;
    }
  }
}

function base(role: "user" | "assistant", kind: string, text: string, extra: Partial<Message> = {}): Message {
  return {
    id: nextId--,
    line_no: 0,
    uuid: null,
    parent_uuid: null,
    ts: Date.now(),
    role,
    kind,
    text,
    tool_name: null,
    tool_input: null,
    tool_use_id: null,
    tool_summary: null,
    is_error: 0,
    is_sidechain: 0,
    agent_id: null,
    model: null,
    truncated: 0,
    ...extra,
  };
}

/** SDK message → index-shaped rows the Conversation component already renders. */
export function eventToMessages(ev: Record<string, unknown>): Message[] {
  const out: Message[] = [];
  const msg = (ev.message ?? {}) as Record<string, unknown>;
  const uuid = typeof ev.uuid === "string" ? ev.uuid : null;
  const side = ev.parent_tool_use_id ? 1 : 0;
  if (ev.type === "assistant" && Array.isArray(msg.content)) {
    (msg.content as Record<string, unknown>[]).forEach((b, i) => {
      if (b.type === "text") out.push(base("assistant", "text", String(b.text ?? ""), { uuid, is_sidechain: side, model: typeof msg.model === "string" ? msg.model : null, line_no: i }));
      else if (b.type === "tool_use") {
        const name = String(b.name ?? "");
        const input = (b.input && typeof b.input === "object" ? b.input : {}) as Record<string, unknown>;
        out.push(base("assistant", "tool_use", summarize(name, input), { uuid, is_sidechain: side, tool_name: name, tool_input: JSON.stringify(input), tool_use_id: String(b.id ?? ""), tool_summary: summarize(name, input), line_no: i }));
      }
    });
  } else if (ev.type === "user") {
    const content = msg.content;
    if (Array.isArray(content)) {
      (content as Record<string, unknown>[]).forEach((b) => {
        if (b.type === "tool_result") out.push(base("user", "tool_result", blockText(b.content), { uuid, is_sidechain: side, tool_use_id: String(b.tool_use_id ?? ""), is_error: b.is_error ? 1 : 0 }));
      });
    }
  }
  return out;
}

type Action = { type: "event"; e: LiveEvent } | { type: "localUser"; text: string; local?: Message["local"] } | { type: "reset" };

function reduce(s: SessionLive, a: Action): SessionLive {
  if (a.type === "reset") return { ...initial, seq: s.seq + 1 };
  if (a.type === "localUser") return { ...s, ephemeral: [...s.ephemeral, base("user", "text", a.text, a.local ? { local: a.local } : {})], seq: s.seq + 1 };
  const e = a.e;
  switch (e.t) {
    case "snapshot": {
      const eph: Message[] = [];
      for (const ev of e.buffer) eph.push(...eventToMessages(ev));
      return { ...s, state: e.state, machine: e.machine, model: e.model, mode: e.mode, slash: strs(e.slash), models: e.models ?? [], pending: e.pending, error: e.error, ephemeral: eph, seq: s.seq + 1 };
    }
    case "hstate": {
      const next = { ...s, state: e.state, machine: e.machine ?? s.machine, model: e.model ?? s.model, mode: e.mode ?? s.mode, error: e.error ?? null, seq: s.seq + 1 };
      if (e.slash) next.slash = strs(e.slash);
      if (e.models?.length) next.models = e.models;
      if (e.state === "starting") next.phase = "starting Claude";
      if (e.state === "running" && !next.phase) next.phase = "thinking";
      if (e.state === "idle") {
        next.partial = { text: "", tool: null };
        next.phase = null;
        if (e.result) next.lastResult = e.result as SessionLive["lastResult"];
      }
      if (e.state === "stopped" || e.state === "error") {
        next.pending = null;
        next.phase = null;
      }
      return next;
    }
    case "perm":
      return { ...s, pending: e.req, phase: e.req ? "asking you" : "thinking", state: e.req ? "waiting" : s.state === "waiting" ? "running" : s.state, seq: s.seq + 1 };
    case "ev": {
      const ev = e.ev;
      // A subagent's frames (parent_tool_use_id set) are not this session's
      // turn: a background agent keeps streaming after the result. Its rows
      // still show, but it must not drive the phase, the partial text or
      // "running" (which put up a Stop with no turn behind it).
      if (ev.parent_tool_use_id) {
        if (ev.type !== "assistant" && ev.type !== "user") return s;
        const rows = eventToMessages(ev);
        return rows.length ? { ...s, ephemeral: [...s.ephemeral, ...rows], seq: s.seq + 1 } : s;
      }
      if (ev.type === "stream_event") {
        const se = (ev.event ?? {}) as Record<string, unknown>;
        const p = { ...s.partial };
        let phase = s.phase ?? "thinking";
        if (se.type === "message_start") {
          p.text = "";
          p.tool = null;
          phase = "thinking";
        } else if (se.type === "content_block_start") {
          const cb = (se.content_block ?? {}) as Record<string, unknown>;
          if (cb.type === "tool_use") {
            p.tool = String(cb.name ?? "tool");
            phase = `calling ${shortTool(p.tool)}`;
          } else if (cb.type === "thinking") phase = "thinking";
          else if (cb.type === "text") phase = "writing";
        } else if (se.type === "content_block_delta") {
          const d = (se.delta ?? {}) as Record<string, unknown>;
          if (d.type === "text_delta") {
            p.text += String(d.text ?? "");
            phase = "writing";
          } else if (d.type === "thinking_delta") phase = "thinking";
        } else if (se.type === "content_block_stop") {
          if (p.tool) phase = `running ${shortTool(p.tool)}`;
          p.tool = null;
        }
        return { ...s, partial: p, phase, state: s.state === "idle" || s.state === "starting" ? "running" : s.state, seq: s.seq + 1 };
      }
      if (ev.type === "assistant" || ev.type === "user") {
        const rows = eventToMessages(ev);
        // A tool result came back: Claude is thinking about it next.
        let phase = s.phase;
        if (ev.type === "user" && rows.some((r) => r.kind === "tool_result")) phase = "thinking";
        if (ev.type === "assistant") {
          const tools = rows.filter((r) => r.kind === "tool_use").map((r) => shortTool(r.tool_name ?? "tool"));
          if (tools.length) phase = `running ${tools.join(", ")}`;
        }
        if (!rows.length) return { ...s, phase, seq: s.seq + 1 };
        // The finished assistant message replaces the text that was streaming.
        const partial = ev.type === "assistant" ? { text: "", tool: null } : s.partial;
        return { ...s, partial, phase, ephemeral: [...s.ephemeral, ...rows], seq: s.seq + 1 };
      }
      if (ev.type === "result") return { ...s, partial: { text: "", tool: null }, phase: null, seq: s.seq + 1 };
      return s;
    }
  }
  return s;
}

function strs(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => (typeof x === "string" ? x : x && typeof x === "object" && "name" in x ? String((x as { name: unknown }).name) : "")).filter(Boolean);
}

export function useSessionLive(id: string | null) {
  const [state, dispatch] = useReducer(reduce, initial);
  useEffect(() => {
    dispatch({ type: "reset" });
    if (!id) return;
    live.start();
    live.sub(id);
    const off = live.on((e) => {
      if ("id" in e && e.id === id) dispatch({ type: "event", e });
    });
    return () => {
      off();
      live.unsub(id);
    };
  }, [id]);
  const addLocalUser = useCallback((text: string, local?: Message["local"]) => dispatch({ type: "localUser", text, local }), []);
  return { live: state, addLocalUser };
}

/**
 * Drop ephemeral rows the index now has. `settled` = the session is idle and
 * nothing is sending, so Claude Code's input queue has drained: a send that
 * still matches nothing while a later prompt has already been answered was
 * lost (interrupted before it was written) and would otherwise sit at the
 * bottom of the chat for good.
 */
export function pruneEphemeral(ephemeral: Message[], indexed: Message[], settled = false): Message[] {
  if (!ephemeral.length) return ephemeral;
  const uuids = new Set<string>();
  const toolResults = new Set<string>();
  const userTexts = new Set<string>();
  for (const m of indexed) {
    if (m.uuid) uuids.add(m.uuid);
    if (m.kind === "tool_result" && m.tool_use_id) toolResults.add(m.tool_use_id);
    if (m.role === "user" && m.kind === "text") userTexts.add(m.text.trim());
  }
  return ephemeral.filter((m) => {
    if (m.uuid && uuids.has(m.uuid)) return false;
    if (m.kind === "tool_result" && m.tool_use_id && toolResults.has(m.tool_use_id)) return false;
    if (m.role === "user" && m.kind === "text" && userTexts.has(m.text.trim())) return false;
    // A send with attachments lands with the agent's notes ("Attached file: …")
    // ahead of the text, or as "(see attachments)" when there was none: match
    // the first user prompt indexed after the send whose text ends with it.
    if (m.local) {
      const want = m.text.trim();
      const afterId = m.local.afterId;
      if (indexed.some((x) => x.id > afterId && x.role === "user" && x.kind === "text" && (!want || x.text.trim().endsWith(want)))) return false;
      if (settled) {
        const later = indexed.find((x) => x.id > afterId && x.role === "user" && x.kind === "text");
        if (later && indexed.some((x) => x.id > later.id && x.role === "assistant")) return false;
      }
    }
    return true;
  });
}
