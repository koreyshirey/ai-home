// Model providers for hosted sessions (docs/PROVIDERS.md).
//
// The host (../host.mjs) owns everything about a session that is not the model:
// the input queue, state, idle stop, permission round-trips to the browser,
// workspaces. A provider owns one model process and nothing else.
//
// Wire format: every provider yields Claude Agent SDK message shapes
// (system/init, stream_event, assistant, user, result). The hub and UI already
// render those, so the Claude provider passes its messages through untouched
// and any other provider translates into them. Input arrives the same way: an
// async iterable of SDK user messages ({type:"user", message:{role, content}}).
//
// A provider module exports:
//   id         "claude" | "codex" | …, also the prefix of its model values
//              ("codex:gpt-6.2"); Claude's model values stay unprefixed.
//   label      shown in the UI
//   available() true when this machine can run it (binary present, logged in)
//   owns?(sessionId) true when this provider has state for that session, so a
//              resume with no model named still reaches the right provider
//   open(OpenOpts) -> Run
//
// Run: AsyncIterable<wire message> plus
//   interrupt(), setMode(mode), setModel(model), supportedModels() ->
//   [{value, name, resolved}], close(); optional stopTask(taskId) for
//   providers with background tasks (host stops them all on Stop)
//
// Permission modes are Claude's names (default, acceptEdits, plan, auto,
// dontAsk, bypassPermissions); a provider maps them onto its own policy.
//
/** @typedef {{ sessionId: string, isNew: boolean, fork: boolean, resumeFrom: string|null,
 *   mode: string, model: string|null, cwd: string, env: Record<string,string>,
 *   input: AsyncIterable<any>, canUseTool: (tool: string, input: any, ctx: any) => Promise<any>,
 *   log: (...a: unknown[]) => void, app?: object|null, settings?: SessionSettings|null }} OpenOpts
 * app: an app session's spec (agent/apps.mjs appSpawn().spec), or absent for the owner's.
 * settings: AI Home Settings for this harness (agent/settings.mjs sessionSettings): apply
 *   basePrompt, skills (pluginDir / per-skill paths) and mcpServers to the session. Null for apps.
 * @typedef {{ basePrompt: string, skills: {name: string, description: string, path: string}[],
 *   pluginDir: string|null, mcpServers: Record<string, any> }} SessionSettings */
import * as claude from "./claude.mjs";
import * as codex from "./codex.mjs";

export const PROVIDERS = [claude, codex];
const BY_ID = new Map(PROVIDERS.map((p) => [p.id, p]));

/** "codex:gpt-6.2" -> ["codex", "gpt-6.2"]; "opus" -> ["claude", "opus"]. */
export function splitModel(model) {
  const m = /^([a-z][a-z0-9-]*):(.*)$/.exec(String(model ?? ""));
  if (m && BY_ID.has(m[1]) && m[1] !== "claude") return [m[1], m[2] || null];
  return ["claude", model || null];
}

/** Which provider runs this session: the model's prefix, else whoever holds its state, else Claude. */
export function resolve(sessionId, model) {
  const [pid, bare] = splitModel(model);
  if (model && pid !== "claude") return { provider: BY_ID.get(pid), model: bare };
  for (const p of PROVIDERS) if (p.id !== "claude" && p.owns?.(sessionId)) return { provider: p, model: null };
  return { provider: claude, model: model || null };
}

export function prefixed(provider, models) {
  if (provider.id === "claude") return models;
  return models.map((m) => ({ ...m, value: `${provider.id}:${m.value}`, name: `${provider.label} · ${m.name}` }));
}

/**
 * Every available provider's models for the New session picker, values
 * already prefixed: [{provider, label, models: [{value, name, resolved}]}].
 * A provider that fails or is slow contributes an empty list.
 */
export async function providerModels() {
  const out = [];
  for (const p of PROVIDERS) {
    let ok = false;
    try {
      ok = p.available();
    } catch {}
    if (!ok) continue;
    let models = [];
    try {
      models = prefixed(p, (await p.listModels?.()) || []);
    } catch {}
    out.push({ provider: p.id, label: p.label, models });
  }
  return out;
}

export function availableProviders() {
  return PROVIDERS.filter((p) => {
    try {
      return p.available();
    } catch {
      return false;
    }
  }).map((p) => ({ id: p.id, label: p.label }));
}
