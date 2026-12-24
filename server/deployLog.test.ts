import { expect, test } from "bun:test";
import { applyLine, newState } from "./deployLog";

// Lines copied from deployhost's auto-dispatch.log, 2026-11-24.
const LOG = `
2026-11-24T08:53:00-0800 push 40da8c23: deploying 1 service(s): frigate
2026-11-24T08:53:00-0800   deploy frigate: dispatched task 3782 (template 4)
2026-11-24T08:55:06-0800   deploy frigate: task 3782 -> success
2026-11-24T08:55:06-0800 push 40da8c23: all deploys succeeded
2026-11-24T08:56:20-0800 queue: push 94987e20 queued at position 1
2026-11-24T08:56:27-0800 push 94987e20: deploying 2 service(s): prometheus, pylonmon-bridge
2026-11-24T08:56:27-0800   deploy prometheus: dispatched task 3784 (template 5)
2026-11-24T08:56:41-0800 queue: manual deploy setup-git-hooks (template 73, by workstation:47f9854c) queued at position 2
2026-11-24T08:57:27-0800   deploy prometheus: task 3784 -> success
2026-11-24T08:57:27-0800   update pylonmon-bridge: dispatched task 3785 (template 88)
2026-11-24T08:58:22-0800   update pylonmon-bridge: task 3785 -> success
2026-11-24T08:58:22-0800 push 94987e20: all deploys succeeded
2026-11-24T08:58:22-0800 queue: manual setup-git-hooks waited 102 s in queue
2026-11-24T08:58:22-0800 manual setup-git-hooks: deploying (template 73, by workstation:47f9854c)
2026-11-24T08:58:22-0800   deploy setup-git-hooks: dispatched task 3786 (template 73)
2026-11-24T08:58:47-0800   deploy setup-git-hooks: task 3786 -> success
2026-11-24T08:58:47-0800 manual setup-git-hooks: succeeded
2026-11-24T13:28:20-0800 push 7eeb0419 (home-app): deploying 1 service(s): home-app
2026-11-24T13:28:20-0800   deploy home-app: dispatched task 3792 (template 34)
2026-11-24T13:29:30-0800   deploy home-app: task 3792 -> error
2026-11-24T13:29:30-0800 push 7eeb0419 (home-app): FAILED for home-app — see https://semaphore.example.dev
2026-11-24T16:05:15-0800   preview manage-unifi-firewall: dispatched task 3798 (template 82)
2026-11-24T16:05:40-0800   preview manage-unifi-firewall: task 3798 -> success
2026-11-24T16:05:40-0800   manage-unifi-firewall: PREVIEW ONLY — nothing was written. Review the task output, then run template 82 by hand to apply.
2026-11-24T16:05:40-0800 push 0f4e6e33: no service-specific changes — dispatching nothing
2026-11-24T17:00:00-0800   apply manage-unifi-wifi: dispatched task 3810 (template 81)
2026-11-24T17:01:00-0800   apply manage-unifi-wifi: task 3810 -> success
2026-11-24T17:02:13-0800 ai-home run: setup swappiness: refused by preflight — quiet hours
2026-11-24T17:03:00-0800 queue: manual deploy setup-swappiness (template 99, by ai-home(override)) queued at position 1
2026-11-24T17:03:00-0800 manual setup-swappiness: deploying (template 99, by ai-home(override))
2026-11-24T17:05:00-0800 queue: manual deploy setup-semaphore-templates (template 76, by ai-home:abcdef12, preview) queued at position 1
2026-11-24T17:05:00-0800 manual setup-semaphore-templates: deploying (template 76, by ai-home:abcdef12, preview)
2026-11-24T17:05:00-0800   check setup-semaphore-templates: dispatched task 3820 (template 76)
2026-11-24T17:05:20-0800   check setup-semaphore-templates: task 3820 -> success
2026-11-24T17:05:20-0800 manual setup-semaphore-templates: succeeded
2026-11-24T21:10:00-0800 push 11112222 (ai-home): deploying 1 service(s): ai-home
2026-11-24T21:10:00-0800 push 11112222 (ai-home): HELD ai-home — quiet hours. Re-checking every 10 min for up to 12 h
`.trim().split("\n");

function parsed() {
  const st = newState("infra");
  for (const l of LOG) applyLine(st, l);
  return st;
}

test("push runs carry their services, tasks and outcome", () => {
  const st = parsed();
  const r = st.runs.get("push:infra:94987e20")!;
  expect(r.state).toBe("succeeded");
  expect(r.services).toEqual(["prometheus", "pylonmon-bridge"]);
  expect(r.queuedAt).toBe(Date.parse("2026-11-24T08:56:20-08:00"));
  const tasks = [...st.tasks.values()].filter((t) => t.runId === r.id).map((t) => [t.id, t.status]);
  expect(tasks).toEqual([[3784, "success"], [3785, "success"]]);
  expect(st.runs.has("push:?:94987e20")).toBe(false);
});

test("a repo-tagged push fails with its note", () => {
  const r = parsed().runs.get("push:home-app:7eeb0419")!;
  expect(r.state).toBe("failed");
  expect(r.notes[0]).toContain("failed: home-app");
});

test("manual runs keep who queued them", () => {
  const st = parsed();
  const r = [...st.runs.values()].find((x) => x.kind === "manual")!;
  expect(r.service).toBe("setup-git-hooks");
  expect(r.by).toBe("workstation:47f9854c");
  expect(r.state).toBe("succeeded");
  expect(st.tasks.get(3786)!.runId).toBe(r.id);
});

test("previews are their own run; the empty push is nothing", () => {
  const st = parsed();
  const p = st.runs.get("preview:3798")!;
  expect(p.state).toBe("succeeded");
  expect(p.notes).toContain("preview only: nothing was written");
  expect(st.runs.get("push:infra:0f4e6e33")!.state).toBe("nothing");
});

test("a hold wins and keeps its reason", () => {
  const r = parsed().runs.get("push:ai-home:11112222")!;
  expect(r.state).toBe("held");
  expect(r.heldReason).toContain("quiet hours");
});

test("a push-applied playbook and an override run", () => {
  const st = parsed();
  const a = [...st.runs.values()].find((x) => x.service === "manage-unifi-wifi")!;
  expect(a.state).toBe("succeeded");
  const o = [...st.runs.values()].find((x) => x.service === "setup-swappiness")!;
  expect(o.by).toBe("ai-home(override)");
  expect(o.state).toBe("deploying");
});

test("an AI Home preview keeps its session tag and its task", () => {
  const st = parsed();
  const r = [...st.runs.values()].find((x) => x.service === "setup-semaphore-templates")!;
  expect(r.by).toBe("ai-home:abcdef12");
  expect(r.state).toBe("succeeded");
  expect(r.notes[0]).toContain("preview");
  expect(st.tasks.get(3820)!.runId).toBe(r.id);
});
