// Parser for the deploy dispatcher's log (config deploys.logFile) (the design notes). Pure: no
// db, no fs, so deployLog.test.ts can feed it lines.
//
// The dispatcher runs deploys one at a time (one queue), so a task line
// ("  deploy frigate: dispatched task 3782 (template 4)") belongs to the run
// that most recently said it was deploying. Previews run before their push's
// own line and get a run of their own.

export type RunState = "queued" | "held" | "deploying" | "succeeded" | "failed" | "nothing";
export type RunKind = "push" | "manual" | "preview";

export interface Run {
  id: string;              // push:<repo>:<sha8> | manual:<svc>:<ts> | preview:<task>
  kind: RunKind;
  repo: string | null;     // push only; null until the deploying line names it (the default repo if none)
  sha: string | null;      // push: first 8 hex of the tip
  service: string | null;  // manual / preview
  by: string | null;       // manual: who queued it
  services: string[];
  state: RunState;
  heldReason: string | null;
  queuedAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  notes: string[];         // lines worth showing that are not tasks (failures, reverts)
}

export interface Task {
  id: number;
  runId: string;
  name: string;            // "deploy frigate", "update pylonmon-bridge"
  template: number;
  status: string;          // dispatched | success | error | TIMEOUT | …
  startedAt: number;
  endedAt: number | null;
}

export interface ParseState {
  runs: Map<string, Run>;
  tasks: Map<number, Task>;
  current: string | null;            // the run whose task lines are arriving
  manualOpen: Map<string, string>;   // service → open manual run id
  changed: Set<string>;              // run ids touched since the caller last cleared it
  defaultRepo: string;               // what a repo-less push line means (config deploys.repo)
}

export function newState(defaultRepo = ""): ParseState {
  return { runs: new Map(), tasks: new Map(), current: null, manualOpen: new Map(), changed: new Set(), defaultRepo };
}

const TS = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d{4}) (.*)$/;
const NOTE_MAX = 12;

export function parseTs(s: string): number {
  // 2026-11-24T08:31:38-0800 → Date wants -08:00
  return Date.parse(s.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
}

function blank(id: string, kind: RunKind, at: number): Run {
  return { id, kind, repo: null, sha: null, service: null, by: null, services: [], state: "queued", heldReason: null, queuedAt: at, startedAt: null, endedAt: null, notes: [] };
}

function note(r: Run, msg: string) {
  r.notes.push(msg);
  if (r.notes.length > NOTE_MAX) r.notes.splice(0, r.notes.length - NOTE_MAX);
}

/** The run for a push, found by sha (the queue line carries no repo). */
function pushRun(st: ParseState, sha: string, repo: string | null, at: number): Run {
  const exact = st.runs.get(`push:${repo ?? "?"}:${sha}`);
  if (exact) return exact;
  // A queue line made it as "?" before the repo was known: adopt it.
  const pending = st.runs.get(`push:?:${sha}`);
  if (pending && repo) {
    st.runs.delete(pending.id);
    pending.id = `push:${repo}:${sha}`;
    pending.repo = repo;
    st.runs.set(pending.id, pending);
    for (const t of st.tasks.values()) if (t.runId === `push:?:${sha}`) t.runId = pending.id;
    if (st.current === `push:?:${sha}`) st.current = pending.id;
    return pending;
  }
  if (pending) return pending;
  // A repo-less push line is the default repo; look for one already named.
  if (!repo) {
    for (const r of st.runs.values()) if (r.kind === "push" && r.sha === sha) return r;
  }
  const r = blank(`push:${repo ?? "?"}:${sha}`, "push", at);
  r.repo = repo;
  r.sha = sha;
  st.runs.set(r.id, r);
  return r;
}

function touch(st: ParseState, r: Run) {
  st.changed.add(r.id);
}

export function applyLine(st: ParseState, line: string): void {
  const m = TS.exec(line);
  if (!m) return;
  const at = parseTs(m[1]);
  if (Number.isNaN(at)) return;
  const msg = m[2];

  // ── task lines (indented two spaces) ──
  let t: RegExpExecArray | null;
  if ((t = /^ {2}(.+?): dispatched task (\d+) \(template (\d+)\)/.exec(msg))) {
    const [, name, id, tpl] = t;
    let runId = st.current;
    if (name.startsWith("preview ")) {
      const r = blank(`preview:${id}`, "preview", at);
      r.service = name.slice(8);
      r.services = [r.service];
      r.state = "deploying";
      r.startedAt = at;
      st.runs.set(r.id, r);
      runId = r.id;
      touch(st, r);
    }
    if (!runId && name.startsWith("apply ")) {
      // A push-applied playbook (PLAYBOOK_DISPATCH) logs no "deploying" line of its own.
      const r = blank(`manual:${name.slice(6)}:${at}`, "manual", at);
      r.service = name.slice(6);
      r.services = [r.service];
      r.by = "push";
      r.state = "deploying";
      r.startedAt = at;
      st.runs.set(r.id, r);
      st.manualOpen.set(r.service, r.id);
      runId = r.id;
      touch(st, r);
    }
    if (!runId) return;
    st.tasks.set(Number(id), { id: Number(id), runId, name, template: Number(tpl), status: "dispatched", startedAt: at, endedAt: null });
    const r = st.runs.get(runId);
    if (r) touch(st, r);
    return;
  }
  if ((t = /^ {2}(.+?): task (\d+) -> (\S+)/.exec(msg))) {
    const task = st.tasks.get(Number(t[2]));
    if (!task) return;
    task.status = t[3];
    task.endedAt = at;
    const r = st.runs.get(task.runId);
    if (r) {
      if (r.kind === "preview" || (r.kind === "manual" && r.by === "push")) {
        r.state = t[3] === "success" ? "succeeded" : "failed";
        r.endedAt = at;
      }
      touch(st, r);
    }
    return;
  }
  if ((t = /^ {2}(\S+): PREVIEW ONLY/.exec(msg))) {
    for (const r of [...st.runs.values()].reverse()) {
      if (r.kind === "preview" && r.service === t[1]) { note(r, "preview only: nothing was written"); touch(st, r); break; }
    }
    return;
  }
  if ((t = /^ {2}(.+)$/.exec(msg)) && st.current) {
    // Other indented lines ("  notify: …", "  frigate: NOT auto-reverting — …").
    const r = st.runs.get(st.current);
    if (r && !/^notify:/.test(t[1])) { note(r, t[1]); touch(st, r); }
    return;
  }

  // ── queue ──
  if ((t = /^queue: push ([0-9a-f]{8}) queued at position (\d+)/.exec(msg))) {
    const r = pushRun(st, t[1], null, at);
    if (r.state === "queued") r.queuedAt = at;
    touch(st, r);
    return;
  }
  if ((t = /^queue: manual deploy (\S+) \(template (\d+), by (.+?)(, preview)?\) queued at position/.exec(msg))) {
    const r = blank(`manual:${t[1]}:${at}`, "manual", at);
    r.service = t[1];
    r.services = [t[1]];
    r.by = t[3];
    if (t[4]) note(r, "preview: check_only, nothing is written");
    st.runs.set(r.id, r);
    st.manualOpen.set(t[1], r.id);
    touch(st, r);
    return;
  }
  if (msg.startsWith("queue:")) return;

  // ── manual ──
  if ((t = /^manual (\S+): deploying \(template (\d+), by (.+?)(?:, preview)?\)$/.exec(msg))) {
    let id = st.manualOpen.get(t[1]);
    let r = id ? st.runs.get(id) : undefined;
    if (!r) {
      r = blank(`manual:${t[1]}:${at}`, "manual", at);
      r.service = t[1];
      r.services = [t[1]];
      st.runs.set(r.id, r);
      id = r.id;
    }
    r.by = t[3];
    r.state = "deploying";
    r.startedAt = at;
    st.current = r.id;
    touch(st, r);
    return;
  }
  if ((t = /^manual (\S+): (succeeded|FAILED|dispatch failed: .*)$/.exec(msg))) {
    const id = st.manualOpen.get(t[1]);
    const r = id ? st.runs.get(id) : undefined;
    if (!r) return;
    r.state = t[2] === "succeeded" ? "succeeded" : "failed";
    if (t[2].startsWith("dispatch failed")) note(r, t[2]);
    r.endedAt = at;
    st.manualOpen.delete(t[1]);
    if (st.current === r.id) st.current = null;
    touch(st, r);
    return;
  }

  // ── push ──
  if (!(t = /^push ([0-9a-f]{8})(?: \(([^)]+)\))?: (.*)$/.exec(msg))) return;
  const [, sha, app, rest] = t;
  const r = pushRun(st, sha, app ?? st.defaultRepo, at);
  touch(st, r);
  let d: RegExpExecArray | null;
  if ((d = /^deploying \d+ service\(s\)(?: \(hold cleared\))?: (.*)$/.exec(rest))) {
    const svcs = d[1].split(",").map((s) => s.trim()).filter(Boolean);
    r.services = [...new Set([...r.services, ...svcs])];
    r.state = "deploying";
    r.heldReason = null;
    r.startedAt ??= at;
    r.endedAt = null;
    st.current = r.id;
  } else if (/^all deploys succeeded/.test(rest)) {
    r.state = "succeeded";
    r.endedAt = at;
    if (st.current === r.id) st.current = null;
  } else if ((d = /^FAILED for (.*)$/.exec(rest))) {
    r.state = "failed";
    r.endedAt = at;
    note(r, `failed: ${d[1]}`);
    if (st.current === r.id) st.current = null;
  } else if ((d = /^HELD (.*)$/.exec(rest))) {
    // Logged after the push's own run, so it wins over that run's "succeeded".
    r.state = "held";
    r.heldReason = d[1];
    r.endedAt = null;
    if (st.current === r.id) st.current = null;
  } else if (/dispatching nothing|nothing left to dispatch|opt-out marker/.test(rest)) {
    if (r.state !== "succeeded" && r.state !== "failed") {
      r.state = "nothing";
      r.endedAt = at;
    }
    note(r, rest);
  } else if (/^AUTO-REVERT/.test(rest) || /Deploy-Override/.test(rest)) {
    note(r, rest);
  }
}
