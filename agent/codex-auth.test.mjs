import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDeviceAuth } from "./codex-auth.mjs";

test("device auth output: link and code", () => {
  const out = "Welcome to Codex\n1. Open this link in your browser\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n\n2. Enter this one-time code (expires in 15 minutes)\n   \x1b[1mK9QV-HDQHY\x1b[0m\n";
  assert.deepEqual(parseDeviceAuth(out), { url: "https://auth.openai.com/codex/device", code: "K9QV-HDQHY" });
  assert.equal(parseDeviceAuth("Welcome to Codex\n1. Open this link"), null);
});
