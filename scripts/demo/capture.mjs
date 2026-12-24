// Screenshots for the README from a scratch hub filled by seed.py.
//   node scripts/demo/capture.mjs <hub url> <out dir>
// Needs playwright (PLAYWRIGHT=<path to the playwright package>, default "playwright").
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
const [base, out] = process.argv.slice(2);

const b = await chromium.launch();
async function ctx(viewport, mobile = false) {
  const c = await b.newContext({ viewport, deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile, colorScheme: "dark" });
  await c.request.post(base + "/api/login", { data: { username: "demo", password: "demo-password" } });
  // The demo machines have no real logins: show them signed in, the normal state.
  await c.route("**/api/overview", async (route) => {
    const res = await route.fetch();
    const j = await res.json();
    (j.machines ?? []).forEach((m, i) => {
      m.cauth = true;
      m.claude = { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", expiresAt: Date.now() + 30 * 864e5, checkedAt: Date.now(), statusError: null, broken: null, probe: null, login: null };
      m.providers = ["codex"];
      m.xauth = true;
      m.codex = { available: true, loggedIn: i === 0, method: i === 0 ? "ChatGPT" : null, checkedAt: Date.now(), statusError: null, login: null };
    });
    await route.fulfill({ response: res, json: j });
  });
  return c;
}
const desk = await ctx({ width: 1440, height: 900 });
const p = await desk.newPage();
const ov = await (await p.request.get(base + "/api/overview")).json();
const sessions = [...(ov.active ?? [])];
const byName = (s) => sessions.find((x) => `${x.display_name} ${x.ai_title ?? ""} ${x.name ?? ""}`.toLowerCase().includes(s))?.id;
const shot = async (page, path, name) => {
  await page.goto(base + path, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  // The demo machines have no real Claude login: hide that badge.
  await page.evaluate(() => document.querySelectorAll("button").forEach((b) => /sign in to Claude|login expired/.test(b.textContent ?? "") && b.remove()));
  await page.screenshot({ path: `${out}/${name}.png` });
  console.log("wrote", name, path);
  if (path.includes("undefined")) throw new Error(`no session for ${name}`);
};
await p.goto(`${base}/s/${byName("dark mode")}`, { waitUntil: "networkidle" });
await p.keyboard.press("Alt+i"); // open the right pane
await shot(p, `/s/${byName("dark mode")}`, "session-pane");
await shot(p, "/settings?s=skills", "settings");
await shot(p, "/usage", "usage");
const phone = await (await ctx({ width: 390, height: 844 }, true)).newPage();
await shot(phone, "/", "phone-list");
await shot(phone, `/s/${byName("search")}`, "phone-session");
await shot(phone, "/settings", "phone-accounts");
await b.close();
