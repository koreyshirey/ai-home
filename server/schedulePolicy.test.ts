// The TS evaluator against the same cases as infra scripts/tests/test_aihome_run.py (P1–P8).
import { expect, test } from "bun:test";
import seed from "./fixtures/schedules.seed.json";
import { blocking, fnmatch, norm, setOwnerIdentity, validate, type Policy } from "../src/schedulePolicy";

// The reference deployment names its owner identity "sam" (config schedules.ownerIdentity).
setOwnerIdentity("sam", "Sam");

// Wall-clock Pacific (PST in December = UTC-8). 2026-12-11 is a Friday.
const at = (d: number, h: number, m = 0) => new Date(Date.UTC(2026, 11, d, h + 8, m));
const p = seed as Policy;

test("P1 the seed policy is valid", () => expect(validate(seed)).toEqual([]));

test("P2 seed blocks claude/unattended/push overnight", () => {
  for (const w of ["claude", "unattended", "push"]) expect(blocking(p, w, "setup git-hooks", at(8, 22)).length).toBe(1);
  expect(blocking(p, "push", "frigate", at(9, 7, 59)).length).toBe(1);
});

test("P3 seed lets everyone through at 08:00", () => expect(blocking(p, "push", "frigate", at(9, 8))).toEqual([]));

test("P4 sam is never blocked, dkron not by the seed", () => {
  expect(blocking(p, "sam", "frigate", at(8, 23))).toEqual([]);
  expect(blocking(p, "dkron", "frigate", at(8, 23))).toEqual([]);
});

const fri: Policy = { timezone: "America/Los_Angeles", rules: [{ id: "fri", who: ["claude"], templates: ["setup-*"], days: ["fri"], from: "18:00", to: "02:00" }] };

test("P5 an overnight window belongs to the day it starts", () => {
  expect(blocking(fri, "claude", "setup git-hooks", at(11, 19)).length).toBe(1);
  expect(blocking(fri, "claude", "setup-git-hooks", at(12, 1)).length).toBe(1);
  expect(blocking(fri, "claude", "setup git-hooks", at(13, 1))).toEqual([]);
  expect(blocking(fri, "claude", "setup git-hooks", at(10, 19))).toEqual([]);
});

test("P6 globs match names with spaces or dashes, not other templates", () => {
  expect(blocking(fri, "claude", "frigate", at(11, 19))).toEqual([]);
  expect(norm("Setup  git-hooks")).toBe("setup-git-hooks");
  expect(fnmatch("setup-git-hooks", "setup-[fg]*")).toBe(true);
  expect(fnmatch("setup-git-hooks", "setup-[!g]*")).toBe(false);
  expect(fnmatch("a[b", "a[b")).toBe(true);
  expect(fnmatch("frigate", "frig?te")).toBe(true);
});

test("P7 validate names every problem", () => {
  expect(validate({ rules: [{ id: "x", who: ["sam", "bob"], templates: [], from: "9", to: "9" }] }).length).toBe(4);
});

test("P8 duplicate ids refused", () => {
  expect(validate({ rules: [fri.rules[0], fri.rules[0]] }).some((e) => e.includes("duplicate"))).toBe(true);
});

test("a same-day window and a bad timezone", () => {
  const day: Policy = { timezone: "America/Los_Angeles", rules: [{ id: "d", who: ["dkron"], templates: ["frigate"], days: ["sat", "sun"], from: "10:00", to: "12:00" }] };
  expect(blocking(day, "dkron", "frigate", at(12, 11)).length).toBe(1); // Sat
  expect(blocking(day, "dkron", "frigate", at(11, 11))).toEqual([]); // Fri
  expect(validate({ timezone: "Mars/Olympus", rules: [] })).toEqual(['unknown timezone "Mars/Olympus"']);
});

test("days: absent or undefined = every day, explicit null refused (as the Python)", () => {
  const r = { id: "a", who: ["claude"], templates: ["*"], from: "09:00", to: "10:00" };
  expect(validate({ rules: [r] })).toEqual([]);
  expect(validate({ rules: [{ ...r, days: undefined }] })).toEqual([]);
  expect(validate({ rules: [{ ...r, days: null }] }).length).toBe(1);
});
