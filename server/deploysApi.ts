// /api/deploys (the design notes). Behind the login like the rest of /api.
import { Hono } from "hono";
import { getRun, listRuns, notePageOpen, requestRelease, requestRun, runForTask, runnable, sessionDeploys, taskOutput, anyActive, semaphoreEnabled } from "./deploys";
import config from "./config";
import { catalog, fixRun, templateDetail } from "./deployActions";
import { requestOf } from "./deploys";

export const deploysApi = new Hono();

deploysApi.get("/", async (c) => {
  notePageOpen();
  const limit = Math.min(Number(c.req.query("limit") ?? 60), 300);
  const before = Number(c.req.query("before") ?? 0) || undefined;
  return c.json(await listRuns({ limit, before, repo: c.req.query("repo") || undefined, q: c.req.query("q")?.trim() || undefined }));
});

/** For the nav dot: is anything queued, held or deploying. */
deploysApi.get("/active", (c) => c.json({ active: anyActive(), enabled: semaphoreEnabled() }));

deploysApi.get("/templates", async (c) => c.json(await runnable()));

deploysApi.post("/run", async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { template?: string; override?: boolean; preview?: boolean; sessionId?: string };
  if (!b.template) return c.json({ ok: false, message: "template required" }, 400);
  const r = await requestRun(b.template, !!b.override, { preview: !!b.preview, sessionId: b.sessionId ?? null });
  console.log(`[deploys] run ${b.template}${b.override ? " (override)" : ""}: ${r.ok ? "queued" : "refused"}: ${r.message.split("\n")[0]}`);
  return c.json(r);
});

deploysApi.get("/session/:id", (c) => c.json({ runs: sessionDeploys(c.req.param("id")) }));

deploysApi.get("/task/:tid/output", async (c) => {
  notePageOpen();
  const tid = Number(c.req.param("tid"));
  if (!Number.isInteger(tid) || tid <= 0) return c.json({ error: "bad task id" }, 400);
  return c.json({ ...(await taskOutput(tid)), run: runForTask(tid), url: `${config.semaphore.publicUrl}/project/${config.semaphore.project}/history?t=${tid}` });
});

/** Every template, with what AI Home may do with it (the chat cards' source). */
deploysApi.get("/catalog", async (c) => c.json(await catalog()));

deploysApi.get("/template/:t", async (c) => {
  notePageOpen();
  const d = await templateDetail(decodeURIComponent(c.req.param("t")));
  return d ? c.json(d) : c.json({ error: "no such template" }, 404);
});

/** A Run… request: which run it became, once the queue line lands. */
deploysApi.get("/request/:rid", (c) => {
  const q = requestOf(c.req.param("rid"));
  if (!q) return c.json({ error: "not found" }, 404);
  return c.json({ request: q, run: q.run_id ? getRun(q.run_id) : null });
});

/** Release a held push now, as the owner (#559): no schedule applies to them; override also skips rain/timers. */
deploysApi.post("/:id/release", async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { override?: boolean };
  const id = decodeURIComponent(c.req.param("id"));
  const r = await requestRelease(id, b.override === true);
  console.log(`[deploys] release ${id}${b.override ? " (override)" : ""}: ${r.ok ? "ok" : "refused"}: ${r.message.split("\n")[0]}`);
  return c.json(r); // ok:false carries the reason, like /run
});

/** Fix it: hand a failed run to a session (one that exists, or a new one on a machine). */
deploysApi.post("/:id/fix", async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { sessionId?: string; machine?: string };
  const r = await fixRun(decodeURIComponent(c.req.param("id")), b);
  return "error" in r ? c.json({ error: r.error }, r.status as 404) : c.json(r);
});

// Last: run ids contain colons ("push:infra:40da8c23"), so they come URI-encoded.
deploysApi.get("/:id", (c) => {
  notePageOpen();
  const run = getRun(decodeURIComponent(c.req.param("id")));
  return run ? c.json({ run, semaphoreUrl: config.semaphore.publicUrl, project: config.semaphore.project }) : c.json({ error: "not found" }, 404);
});
