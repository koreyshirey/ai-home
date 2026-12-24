// Same password + cookie session scheme as home-app (home-app repo, server/auth.ts),
// trimmed to a single role: AI Home has exactly one user, the owner.
import { randomBytes } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import config from "./config";

export interface User {
  username: string;
  displayName: string;
  passwordHash: string;
  created: string;
}

interface Session {
  username: string;
  created: number;
  lastSeen: number;
  userAgent: string;
}

const USERS_FILE = join(config.dataDir, "users.json");
const SESSIONS_FILE = join(config.dataDir, "sessions.json");
const SESSION_MS = config.sessionDays * 24 * 60 * 60 * 1000;
const MAX_FAILURES = 5;
const LOCKOUT_MS = 15 * 60 * 1000;

let users: User[] = [];
let sessions: Record<string, Session> = {};
const failures = new Map<string, { count: number; lockedUntil: number }>();

function loadJson<T>(path: string, fallback: T): T {
  try {
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    console.error(`failed to load ${path}:`, err);
  }
  return fallback;
}

export function initAuth() {
  mkdirSync(config.dataDir, { recursive: true });
  users = loadJson(USERS_FILE, []);
  sessions = loadJson(SESSIONS_FILE, {});
  const now = Date.now();
  let changed = false;
  for (const [t, s] of Object.entries(sessions)) {
    if (now - s.lastSeen > SESSION_MS) {
      delete sessions[t];
      changed = true;
    }
  }
  if (changed) saveSessions();
}

function saveUsers() {
  writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), { mode: 0o600 });
}
function saveSessions() {
  writeFileSync(SESSIONS_FILE, JSON.stringify(sessions), { mode: 0o600 });
}

export function hasUsers() {
  return users.length > 0;
}
/** Usernames only (central sign-in maps onto these, server/centralAuth.ts). */
export function listUsers(): { username: string }[] {
  return users.map((u) => ({ username: u.username }));
}
/** The name notes and briefs use for the person: config.owner, else the first account's display name. */
export function ownerName(): string {
  return config.owner || users[0]?.displayName || users[0]?.username || "the user";
}
export function getUser(username: string) {
  return users.find((u) => u.username === username.toLowerCase());
}

export async function createUser(username: string, password: string, displayName: string): Promise<User> {
  const name = username.toLowerCase().trim();
  if (!/^[a-z0-9_]{2,32}$/.test(name)) throw new Error("invalid username");
  if (password.length < 8) throw new Error("password must be at least 8 characters");
  if (getUser(name)) throw new Error("user already exists");
  const user: User = {
    username: name,
    displayName: displayName.trim() || name,
    passwordHash: await Bun.password.hash(password, { algorithm: "argon2id" }),
    created: new Date().toISOString(),
  };
  users.push(user);
  saveUsers();
  return user;
}

export function isLockedOut(key: string) {
  const f = failures.get(key);
  return !!f && f.lockedUntil > Date.now();
}

export async function verifyLogin(username: string, password: string, ip: string): Promise<User | null> {
  const key = `${ip}:${username.toLowerCase()}`;
  if (isLockedOut(key)) return null;
  const user = getUser(username);
  const ok = user ? await Bun.password.verify(password, user.passwordHash) : false;
  if (!ok) {
    const f = failures.get(key) ?? { count: 0, lockedUntil: 0 };
    f.count += 1;
    if (f.count >= MAX_FAILURES) {
      f.lockedUntil = Date.now() + LOCKOUT_MS;
      f.count = 0;
    }
    failures.set(key, f);
    return null;
  }
  failures.delete(key);
  return user!;
}

export function createSession(username: string, userAgent: string): string {
  const token = randomBytes(32).toString("hex");
  sessions[token] = { username, created: Date.now(), lastSeen: Date.now(), userAgent: userAgent.slice(0, 200) };
  saveSessions();
  return token;
}

export function getSessionUser(token: string | undefined): User | null {
  if (!token) return null;
  const s = sessions[token];
  if (!s) return null;
  const now = Date.now();
  if (now - s.lastSeen > SESSION_MS) {
    delete sessions[token];
    saveSessions();
    return null;
  }
  if (now - s.lastSeen > 60 * 60 * 1000) {
    s.lastSeen = now;
    saveSessions();
  } else {
    s.lastSeen = now;
  }
  return getUser(s.username) ?? null;
}

export function destroySession(token: string | undefined) {
  if (token && sessions[token]) {
    delete sessions[token];
    saveSessions();
  }
}
