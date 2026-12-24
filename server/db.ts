import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import config from "./config";

mkdirSync(config.dataDir, { recursive: true });

// ── Stores (the design notes) ─────────────────────────────────────────
// the owner's archive is the main database. Each app that drives sessions through
// a service identity (the trading desk) has its own database with the same
// schema (server/apps.ts). Which one a statement runs against is the current
// scope: a request under /api/apps/:app, a service's request, or an agent
// frame about an app's session or transcript runs inside that app's scope;
// everything else is the main archive. The rest of the hub keeps calling
// `db` and never names a store, so an app row can't reach the owner's list by a
// forgotten filter: it is in another file.
export interface Scope {
  app: string;
  db: Database;
}
const scope = new AsyncLocalStorage<Scope | null>();
export const mainDb = new Database(config.dbFile, { create: true });

/** The app whose store is current, or null for the owner's archive. */
export function currentApp(): string | null {
  return scope.getStore()?.app ?? null;
}
/** The database the current scope reads and writes. */
export function currentDb(): Database {
  return scope.getStore()?.db ?? mainDb;
}
/** Run fn against an app's store (null = the main archive). Survives awaits. */
export function inScope<T>(s: Scope | null, fn: () => T): T {
  return scope.run(s, fn);
}

type Stmt = ReturnType<Database["prepare"]>;
// A statement prepared once at module load must still run against whichever
// store is current when it's called: prepare lazily, once per database.
function scopedStatement(sql: string, how: "prepare" | "query"): Stmt {
  const per = new WeakMap<Database, Stmt>();
  const get = () => {
    const d = currentDb();
    let s = per.get(d);
    if (!s) {
      s = how === "query" ? d.query(sql) : d.prepare(sql);
      per.set(d, s);
    }
    return s;
  };
  return new Proxy({} as Stmt, {
    get(_t, k) {
      const s = get() as unknown as Record<PropertyKey, unknown>;
      const v = s[k];
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(s) : v;
    },
  });
}

function scopedTransaction<F extends (...a: any[]) => any>(fn: F) {
  const per = new WeakMap<Database, ReturnType<Database["transaction"]>>();
  return ((...args: Parameters<F>) => {
    const d = currentDb();
    let t = per.get(d);
    if (!t) {
      t = d.transaction(fn);
      per.set(d, t);
    }
    return t(...args);
  }) as unknown as ReturnType<Database["transaction"]>;
}

/** The current store. Same API as a bun:sqlite Database. */
export const db: Database = new Proxy(mainDb, {
  get(_t, k) {
    if (k === "prepare") return (sql: string) => scopedStatement(sql, "prepare");
    if (k === "query") return (sql: string) => scopedStatement(sql, "query");
    if (k === "transaction") return scopedTransaction;
    const d = currentDb() as unknown as Record<PropertyKey, unknown>;
    const v = d[k];
    return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(d) : v;
  },
});

// Tables other modules own (tasks, deploys) exist in every store, so code
// that reads them works in an app's scope too (they just stay empty there).
const extraSchema: ((d: Database) => void)[] = [];
const stores = new Set<Database>();
export function sharedSchema(fn: (d: Database) => void) {
  extraSchema.push(fn);
  for (const d of stores) fn(d);
}

/** Create or upgrade the schema on one database (the main archive or an app's). */
export function initSchema(db: Database) {
  stores.add(db);
  initCore(db);
  for (const fn of extraSchema) fn(db);
}

function initCore(db: Database) {
db.exec("PRAGMA journal_mode=WAL");
db.exec("PRAGMA synchronous=NORMAL");
db.exec("PRAGMA temp_store=MEMORY");

db.exec(`
CREATE TABLE IF NOT EXISTS machines (
  id TEXT PRIMARY KEY,
  hostname TEXT, home TEXT, os TEXT, agent_version TEXT, projects_dir TEXT,
  last_seen INTEGER, online INTEGER DEFAULT 0
);

-- One row per file under ~/.claude/projects on a machine. path is relative to
-- that directory ("<slug>/<id>.jsonl", "<slug>/<id>/subagents/x.jsonl", ...).
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  machine TEXT NOT NULL, path TEXT NOT NULL,
  bytes INTEGER DEFAULT 0, parsed_bytes INTEGER DEFAULT 0, line_no INTEGER DEFAULT 0,
  session_id TEXT, kind TEXT, agent_id TEXT, mtime INTEGER,
  UNIQUE(machine, path)
);
CREATE INDEX IF NOT EXISTS files_session ON files(session_id);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  machine TEXT,                 -- machine whose copy last grew
  machines TEXT DEFAULT '[]',   -- every machine that holds a copy
  slug TEXT, cwd TEXT,
  name TEXT, ai_title TEXT, first_prompt TEXT,
  started_at INTEGER, last_at INTEGER,
  models TEXT DEFAULT '[]', branch TEXT, version TEXT, entrypoint TEXT,
  turns INTEGER DEFAULT 0, tool_calls INTEGER DEFAULT 0,
  input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
  cache_read INTEGER DEFAULT 0, cache_create INTEGER DEFAULT 0,
  status TEXT DEFAULT 'active', archived_at INTEGER,
  forked_from TEXT, continued_from TEXT,
  summary TEXT, pruned_at INTEGER,
  repos TEXT DEFAULT '[]', effort TEXT, tasks TEXT DEFAULT '[]', tags TEXT DEFAULT '[]',
  set_fields TEXT DEFAULT '[]', -- which of name/repos/effort/tasks the owner set by hand
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS sessions_status_last ON sessions(status, last_at DESC);
CREATE INDEX IF NOT EXISTS sessions_machine ON sessions(machine, status);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL, file_id INTEGER NOT NULL, line_no INTEGER,
  uuid TEXT, block_idx INTEGER DEFAULT 0, parent_uuid TEXT, ts INTEGER,
  role TEXT, kind TEXT,
  text TEXT,            -- what was said: prompts, replies, tool-call summaries
  aux TEXT,             -- what came back: tool results (searchable, ranked low)
  tool_name TEXT, tool_input TEXT, tool_use_id TEXT, tool_summary TEXT, is_error INTEGER DEFAULT 0,
  is_sidechain INTEGER DEFAULT 0, agent_id TEXT,
  model TEXT, api_msg_id TEXT,
  input_tokens INTEGER, output_tokens INTEGER, cache_read INTEGER, cache_create INTEGER,
  truncated INTEGER DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS messages_uuid ON messages(uuid, block_idx) WHERE uuid IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_session ON messages(session_id, id);
CREATE INDEX IF NOT EXISTS messages_file ON messages(file_id);
-- A tool result's call (tasks integration: was this a veans create?).
CREATE INDEX IF NOT EXISTS messages_tool_use ON messages(tool_use_id) WHERE kind = 'tool_use';

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text, aux, session_id UNINDEXED, content='messages', content_rowid='id', tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text, aux, session_id) VALUES (new.id, new.text, new.aux, new.session_id);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text, aux, session_id) VALUES ('delete', old.id, old.text, old.aux, old.session_id);
END;

-- Paths a session touched, by tool. Feeds repo derivation and the Files tab.
CREATE TABLE IF NOT EXISTS session_paths (
  session_id TEXT NOT NULL, path TEXT NOT NULL,
  reads INTEGER DEFAULT 0, writes INTEGER DEFAULT 0, edits INTEGER DEFAULT 0,
  first_msg INTEGER, last_msg INTEGER,
  PRIMARY KEY(session_id, path)
);

-- Things the transcript referenced: task numbers, repos, commits.
CREATE TABLE IF NOT EXISTS session_refs (
  session_id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, count INTEGER DEFAULT 1,
  PRIMARY KEY(session_id, kind, value)
);

-- Interactive sessions a machine's agent currently sees in ~/.claude/sessions.
CREATE TABLE IF NOT EXISTS running (
  machine TEXT NOT NULL, session_id TEXT NOT NULL,
  pid INTEGER, entrypoint TEXT, status TEXT, name TEXT, cwd TEXT, started_at INTEGER, updated INTEGER,
  PRIMARY KEY(machine, session_id)
);
`);

db.exec(`
-- What a session produced (phase 4). Text kinds carry their content; binary
-- files are fetched from the machine on demand and cached under blobs/<sha>.
CREATE TABLE IF NOT EXISTS artifacts (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL, file_id INTEGER, line_no INTEGER, uuid TEXT, block_idx INTEGER DEFAULT 0,
  ts INTEGER, kind TEXT NOT NULL,          -- markdown | code | html | svg | data | image | model | pdf | edit | page | other
  path TEXT, title TEXT, mime TEXT, size INTEGER,
  version INTEGER DEFAULT 1,               -- nth write of the same path in this session
  content TEXT,                            -- text kinds (capped), or base64 for inline images
  meta TEXT DEFAULT '{}',                  -- edit: old/new; page: description/url
  machine TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS artifacts_uuid ON artifacts(uuid, block_idx, kind) WHERE uuid IS NOT NULL;
CREATE INDEX IF NOT EXISTS artifacts_session ON artifacts(session_id, id);
CREATE INDEX IF NOT EXISTS artifacts_kind ON artifacts(kind, ts DESC);
CREATE INDEX IF NOT EXISTS artifacts_file ON artifacts(file_id);

-- Commits across every repo under the git dir (git plugin), scanned from the bare repos.
CREATE TABLE IF NOT EXISTS commits (
  repo TEXT NOT NULL, sha TEXT NOT NULL, short TEXT NOT NULL,
  parents TEXT, author TEXT, email TEXT, date INTEGER, subject TEXT, body TEXT,
  claude INTEGER DEFAULT 0,       -- Co-Authored-By: Claude trailer
  tasks TEXT DEFAULT '[]',        -- Refs: #NN
  files INTEGER, additions INTEGER, deletions INTEGER,
  PRIMARY KEY (repo, sha)
);
CREATE INDEX IF NOT EXISTS commits_date ON commits(date DESC);
CREATE INDEX IF NOT EXISTS commits_short ON commits(short);

-- Which session produced a commit: the short sha appeared in a tool result
-- (git's "[main abc1234] subject" line) in that session.
CREATE TABLE IF NOT EXISTS session_commits (
  session_id TEXT NOT NULL, repo TEXT NOT NULL, sha TEXT NOT NULL, message_id INTEGER,
  PRIMARY KEY (session_id, repo, sha)
);
CREATE INDEX IF NOT EXISTS session_commits_sha ON session_commits(repo, sha);

-- Background work a session started (Bash run_in_background, Monitor, a
-- background subagent): open until its final <task-notification> arrives.
-- A session whose turn ended with one open is waiting on that, not on the owner.
CREATE TABLE IF NOT EXISTS bg_tasks (
  session_id TEXT NOT NULL, tool_use_id TEXT NOT NULL, task_id TEXT, label TEXT,
  started_at INTEGER, done_at INTEGER, PRIMARY KEY (session_id, tool_use_id)
);

-- One row per model call, from any harness (USAGE.md). Filled at ingest from
-- the transcripts (key = API message id, MAX of the duplicated block rows) and
-- from agent-shipped rows for harnesses that are not archived here (Codex
-- exec). Survives transcript pruning, so usage history stays complete.
-- source/machine/repo/entry are set for agent rows; archived sessions take
-- theirs from the sessions table at query time.
CREATE TABLE IF NOT EXISTS usage_calls (
  key TEXT PRIMARY KEY, session_id TEXT, ts INTEGER, model TEXT,
  input INTEGER DEFAULT 0, output INTEGER DEFAULT 0, cache_read INTEGER DEFAULT 0, cache_write INTEGER DEFAULT 0,
  source TEXT, machine TEXT, repo TEXT, entry TEXT
);
CREATE INDEX IF NOT EXISTS usage_calls_ts ON usage_calls(ts);
-- Turns per day for the usage page, without scanning every message.
CREATE INDEX IF NOT EXISTS messages_turns ON messages(ts) WHERE role = 'user' AND kind = 'text' AND is_sidechain = 0;

-- Subscription limit snapshots per account and window (5-hour session,
-- weekly...), reported by the agents every few minutes. History drives the
-- burn rate behind "runs out at".
CREATE TABLE IF NOT EXISTS usage_limits (
  account TEXT NOT NULL, win TEXT NOT NULL, ts INTEGER NOT NULL,
  pct REAL, resets_at INTEGER, window_min INTEGER, plan TEXT, label TEXT,
  PRIMARY KEY (account, win, ts)
);

-- Small key/value store: index_version drives the re-index on boot.
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);

-- Files pulled from a machine, keyed by content hash.
CREATE TABLE IF NOT EXISTS blobs (
  sha TEXT PRIMARY KEY, size INTEGER, mime TEXT, path TEXT, machine TEXT, fetched_at INTEGER, mtime INTEGER
);
`);

// Additive migrations: columns the first schema did not have.
for (const stmt of [
  `ALTER TABLE machines ADD COLUMN git TEXT`,      // last git status report per repo (JSON)
  `ALTER TABLE machines ADD COLUMN git_at INTEGER`,
  `ALTER TABLE sessions ADD COLUMN model_pref TEXT`, // model the owner picked; used when the session is (re)started
  `ALTER TABLE sessions ADD COLUMN workspace TEXT`,  // {id,title,machine}: the ws worktree the session runs in (the design notes)
  // Read state (unread = a reply the owner has not looked at): reply_at is Claude's
  // last top-level text, user_at the owner's last message (replying = read it),
  // seen_at the last time an AI Home client had the session open and visible.
  `ALTER TABLE sessions ADD COLUMN reply_at INTEGER`,
  `ALTER TABLE sessions ADD COLUMN user_at INTEGER`,
  `ALTER TABLE sessions ADD COLUMN seen_at INTEGER`,
]) {
  try {
    db.exec(stmt);
  } catch {
    /* already there */
  }
}
}

initSchema(mainDb);

// Retired machines: gone from the machine list (nav, filters, new-session
// picker). Their sessions stay in the archive under their origin machine.
// One-off cleanup for machines that no longer exist.
// An active session left on one can never run again: archive it (a flag).
db.exec(`DELETE FROM machines WHERE id IN ('mba')`);
db.exec(`UPDATE sessions SET status = 'archived', archived_at = COALESCE(archived_at, unixepoch() * 1000) WHERE status = 'active' AND machine IN ('mba')`);

export function getMeta(k: string): string | null {
  return (db.prepare(`SELECT v FROM meta WHERE k = ?`).get(k) as { v: string } | null)?.v ?? null;
}
export function setMeta(k: string, v: string) {
  db.prepare(`INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)`).run(k, v);
}

export function nowMs() {
  return Date.now();
}

export function json<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}
