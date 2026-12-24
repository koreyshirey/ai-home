// Web push: the one user, several devices. VAPID keys are generated on first
// run and kept in the data dir; subscriptions likewise. Same scheme as home-app.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import webpush from "web-push";
import config from "./config";

interface PushSub {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  created: string;
  userAgent: string;
}

export interface PushPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
  sessionId?: string;
  kind?: "done" | "waiting" | "error";
}

const VAPID_FILE = join(config.dataDir, "vapid.json");
const SUBS_FILE = join(config.dataDir, "push.json");

let subs: PushSub[] = [];
let publicKey = "";

export function initPush() {
  let keys: { publicKey: string; privateKey: string };
  if (existsSync(VAPID_FILE)) keys = JSON.parse(readFileSync(VAPID_FILE, "utf8"));
  else {
    keys = webpush.generateVAPIDKeys();
    writeFileSync(VAPID_FILE, JSON.stringify(keys), { mode: 0o600 });
    console.log("[push] generated VAPID keys");
  }
  publicKey = keys.publicKey;
  webpush.setVapidDetails(config.origin.startsWith("https:") ? config.origin : "mailto:ai-home@localhost", keys.publicKey, keys.privateKey);
  try {
    if (existsSync(SUBS_FILE)) subs = JSON.parse(readFileSync(SUBS_FILE, "utf8"));
  } catch (err) {
    console.error("[push] failed to load subscriptions:", err);
  }
  console.log(`[push] ${subs.length} subscription(s)`);
}

function save() {
  writeFileSync(SUBS_FILE, JSON.stringify(subs, null, 2), { mode: 0o600 });
}

export function vapidPublicKey() {
  return publicKey;
}

export function subscriptionCount() {
  return subs.length;
}

export function addSubscription(subscription: { endpoint?: string; keys?: { p256dh?: string; auth?: string } }, userAgent: string) {
  const { endpoint, keys } = subscription ?? {};
  if (!endpoint?.startsWith("https://") || !keys?.p256dh || !keys?.auth) throw new Error("invalid subscription");
  subs = subs.filter((s) => s.endpoint !== endpoint);
  subs.push({ endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, created: new Date().toISOString(), userAgent: userAgent.slice(0, 200) });
  save();
}

export function removeSubscription(endpoint: string) {
  const before = subs.length;
  subs = subs.filter((s) => s.endpoint !== endpoint);
  if (subs.length !== before) save();
}

/** Push to every device, or only to `only` (endpoints) when given. */
export async function sendToAll(payload: PushPayload, opts: { only?: Set<string> | null } = {}): Promise<number> {
  const targets = opts.only ? subs.filter((s) => opts.only!.has(s.endpoint)) : subs;
  if (!targets.length) return 0;
  const body = JSON.stringify(payload);
  let sent = 0;
  const gone: string[] = [];
  await Promise.all(
    targets.map(async (sub) => {
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, body, { TTL: 3600 });
        sent++;
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) gone.push(sub.endpoint);
        else console.error(`[push] send failed (${status ?? "?"}):`, (err as Error).message);
      }
    }),
  );
  if (gone.length) {
    subs = subs.filter((s) => !gone.includes(s.endpoint));
    save();
  }
  return sent;
}
