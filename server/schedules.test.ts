// The queue's hold on the schedule (#559): judged as "unattended", fail closed.
import { afterEach, expect, test } from "bun:test";
import { setPolicyForTest, unattendedHold } from "./schedules";
import seed from "./fixtures/schedules.seed.json";
import type { Policy } from "../src/schedulePolicy";

const at = (d: number, h: number, m = 0) => new Date(Date.UTC(2026, 11, d, h + 8, m)); // PST
afterEach(() => setPolicyForTest(null));

test("the seed holds the queue overnight and lets it go at 08:00", async () => {
  setPolicyForTest(seed as Policy);
  expect(await unattendedHold(at(8, 22))).toContain("schedule quiet-hours");
  expect(await unattendedHold(at(9, 8))).toBeNull();
});

test("a rule for one template, or for another identity, does not pause the queue", async () => {
  setPolicyForTest({ rules: [
    { id: "frig", who: ["unattended"], templates: ["frigate"], from: "00:00", to: "23:59" },
    { id: "push", who: ["push"], templates: ["*"], from: "00:00", to: "23:59" },
  ] });
  expect(await unattendedHold(at(8, 12))).toBeNull();
});

test("an unreadable policy pauses it (fail closed)", async () => {
  process.env.AIHOME_SCHEDULES_FILE = "/nonexistent/schedules.json";
  try {
    expect(await unattendedHold(at(8, 12))).toContain("unreadable");
  } finally {
    delete process.env.AIHOME_SCHEDULES_FILE;
  }
});
