// App stores (the design notes): an app's transcript, its session row and
// every message land in the app's own database, never in Sam's archive,
// and an adopted session's later chunks follow it there.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.AIHOME_DATA_DIR ??= mkdtempSync(join(tmpdir(), "aih-apps-"));
const { mainDb, db, currentApp } = await import("./db");
const apps = await import("./apps");
const ingest = await import("./ingest");
const { adoptSessions, parseAdopt } = await import("./appAdopt");
const { default: config } = await import("./config");

const user = (sid: string, uuid: string, text: string) =>
  JSON.stringify({ type: "user", sessionId: sid, uuid, timestamp: new Date().toISOString(), cwd: "/x", message: { role: "user", content: text } }) + "\n";

const count = (d: typeof mainDb, sql: string, ...a: unknown[]) => (d.prepare(sql).get(...(a as never[])) as { n: number }).n;

describe("app stores", () => {
  test("paths and cwds map to their app", () => {
    expect(apps.appForPath("-home-sam--aihome-apps-trader-aihome-run/abc.jsonl")).toBe("trader-aihome");
    expect(apps.appForPath("-home-sam-projects/abc.jsonl")).toBe(null);
    expect(apps.appForCwd("/home/sam/.aihome/apps/trader-aihome/run")).toBe("trader-aihome");
    expect(apps.appForCwd("/home/sam/projects")).toBe(null);
    expect(apps.validApp("../x")).toBe(false);
  });

  test("an app's transcript is indexed into its own store only", () => {
    const sid = "11111111-1111-4111-8111-111111111111";
    const path = `-home-sam--aihome-apps-demo-run/${sid}.jsonl`;
    const r = ingest.appendFromAgent("workstation", path, 0, Buffer.from(user(sid, "u-1", "secret app prompt")), Date.now());
    expect(r.ok).toBe(true);
    ingest.flushDirty();
    const store = apps.appScope("demo").db;
    expect(count(store, `SELECT COUNT(*) n FROM messages WHERE session_id = ?`, sid)).toBe(1);
    expect(count(store, `SELECT COUNT(*) n FROM sessions WHERE id = ?`, sid)).toBe(1);
    expect(count(mainDb, `SELECT COUNT(*) n FROM messages WHERE session_id = ?`, sid)).toBe(0);
    expect(count(mainDb, `SELECT COUNT(*) n FROM sessions WHERE id = ?`, sid)).toBe(0);
    expect(count(mainDb, `SELECT COUNT(*) n FROM files WHERE path = ?`, path)).toBe(0);
    expect(existsSync(join(config.dataDir, "apps", "demo", "transcripts", "workstation", path))).toBe(true);
    expect(existsSync(join(config.transcriptsDir, "workstation", path))).toBe(false);
    expect(apps.appForSession(sid)).toBe("demo");
    // The agent's offsets cover every store.
    expect(ingest.offsetsFor("workstation")[path]).toBeGreaterThan(0);
  });

  test("Sam's transcript stays in the main store", () => {
    const sid = "22222222-2222-4222-8222-222222222222";
    const path = `-home-sam-projects/${sid}.jsonl`;
    ingest.appendFromAgent("workstation", path, 0, Buffer.from(user(sid, "u-2", "hello")), Date.now());
    ingest.flushDirty();
    expect(count(mainDb, `SELECT COUNT(*) n FROM sessions WHERE id = ?`, sid)).toBe(1);
    expect(apps.appForSession(sid)).toBe(null);
  });

  test("the scoped db follows the scope, across awaits", async () => {
    expect(currentApp()).toBe(null);
    const n = await apps.withApp("demo", async () => {
      await new Promise((r) => setTimeout(r, 5));
      return count(db as never, `SELECT COUNT(*) n FROM sessions`);
    });
    expect(n).toBe(count(apps.appScope("demo").db, `SELECT COUNT(*) n FROM sessions`));
    expect(currentApp()).toBe(null);
  });

  test("adoption moves a tagged session out of the archive, and its later chunks follow", async () => {
    const sid = "33333333-3333-4333-8333-333333333333";
    const path = `-home-sam-projects/${sid}.jsonl`;
    const first = user(sid, "u-3", "desk prompt");
    ingest.appendFromAgent("workstation", path, 0, Buffer.from(first), Date.now());
    ingest.flushDirty();
    mainDb.prepare(`UPDATE sessions SET name = 'desk · news · paper-1 · 12-22' WHERE id = ?`).run(sid);
    expect(parseAdopt("demo2=desk · ;bad name=x")).toEqual([{ app: "demo2", prefix: "desk · " }]);
    expect(adoptSessions("demo2", "desk · ")).toBe(1);
    expect(adoptSessions("demo2", "desk · ")).toBe(0); // once
    await ingest.recoverUnparsed();
    const store = apps.appScope("demo2").db;
    expect(count(mainDb, `SELECT COUNT(*) n FROM sessions WHERE id = ?`, sid)).toBe(0);
    expect(count(mainDb, `SELECT COUNT(*) n FROM messages WHERE session_id = ?`, sid)).toBe(0);
    expect(count(store, `SELECT COUNT(*) n FROM messages WHERE session_id = ?`, sid)).toBe(1);
    // A later append on Sam's slug follows the session to the app.
    const r = ingest.appendFromAgent("workstation", path, Buffer.byteLength(first), Buffer.from(user(sid, "u-4", "more")), Date.now());
    expect(r.ok).toBe(true);
    ingest.flushDirty();
    expect(count(store, `SELECT COUNT(*) n FROM messages WHERE session_id = ?`, sid)).toBe(2);
    expect(count(mainDb, `SELECT COUNT(*) n FROM sessions WHERE id = ?`, sid)).toBe(0);
  });
});

// Keep a reference so the import isn't dropped.
void mkdirSync;
void writeFileSync;

describe("quiet test sessions", () => {
  test("archived once quiet, others untouched", async () => {
    const { archiveQuietTestSessions } = await import("./transcript");
    const now = Date.now();
    const ins = mainDb.prepare(`INSERT INTO sessions (id, status, tags, last_at, created_at) VALUES (?, 'active', ?, ?, ?)`);
    ins.run("t-old", '["test","auto"]', now - 3600_000, now - 3600_000);
    ins.run("t-new", '["test"]', now - 60_000, now - 60_000);
    ins.run("k-old", '["infra"]', now - 3600_000, now - 3600_000);
    expect(archiveQuietTestSessions(now)).toBe(1);
    const st = (id: string) => (mainDb.prepare(`SELECT status FROM sessions WHERE id = ?`).get(id) as { status: string }).status;
    expect(st("t-old")).toBe("archived");
    expect(st("t-new")).toBe("active");
    expect(st("k-old")).toBe("active");
  });
});
