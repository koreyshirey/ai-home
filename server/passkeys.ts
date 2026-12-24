// Passkeys, lifted from home-app (home-app repo, server/passkeys.ts).
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type RegistrationResponseJSON,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
} from "@simplewebauthn/server";
import config from "./config";
import type { User } from "./auth";

interface StoredPasskey {
  id: string;
  publicKey: string;
  counter: number;
  transports?: AuthenticatorTransportFuture[];
  username: string;
  name: string;
  created: string;
}

const FILE = join(config.dataDir, "passkeys.json");
const CEREMONY_TTL = 2 * 60 * 1000;

let passkeys: StoredPasskey[] = [];
const ceremonies = new Map<string, { challenge: string; username?: string; expires: number }>();

export function initPasskeys() {
  try {
    if (existsSync(FILE)) passkeys = JSON.parse(readFileSync(FILE, "utf8"));
  } catch (err) {
    console.error("failed to load passkeys:", err);
  }
}

function save() {
  writeFileSync(FILE, JSON.stringify(passkeys, null, 2), { mode: 0o600 });
}

function newCeremony(challenge: string, username?: string) {
  const now = Date.now();
  for (const [id, c] of ceremonies) if (c.expires < now) ceremonies.delete(id);
  const id = randomBytes(16).toString("hex");
  ceremonies.set(id, { challenge, username, expires: now + CEREMONY_TTL });
  return id;
}

function takeCeremony(id: string) {
  const c = ceremonies.get(id);
  ceremonies.delete(id);
  return c && c.expires > Date.now() ? c : null;
}

export async function registrationOptions(user: User) {
  const options = await generateRegistrationOptions({
    rpName: "AI Home",
    rpID: config.rpId,
    userName: user.username,
    userDisplayName: user.displayName,
    userID: new TextEncoder().encode(user.username),
    attestationType: "none",
    excludeCredentials: passkeys.filter((p) => p.username === user.username).map((p) => ({ id: p.id, transports: p.transports })),
    authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
  });
  return { ceremonyId: newCeremony(options.challenge, user.username), options };
}

export async function registrationVerify(user: User, ceremonyId: string, response: RegistrationResponseJSON) {
  const ceremony = takeCeremony(ceremonyId);
  if (!ceremony || ceremony.username !== user.username) throw new Error("ceremony expired — try again");
  const { verified, registrationInfo } = await verifyRegistrationResponse({
    response,
    expectedChallenge: ceremony.challenge,
    expectedOrigin: config.origin,
    expectedRPID: config.rpId,
  });
  if (!verified || !registrationInfo) throw new Error("passkey could not be verified");
  const { credential } = registrationInfo;
  passkeys.push({
    id: credential.id,
    publicKey: Buffer.from(credential.publicKey).toString("base64url"),
    counter: credential.counter,
    transports: credential.transports,
    username: user.username,
    name: `Passkey · ${new Date().toISOString().slice(0, 10)}`,
    created: new Date().toISOString(),
  });
  save();
}

export async function loginOptions() {
  const options = await generateAuthenticationOptions({ rpID: config.rpId, userVerification: "preferred" });
  return { ceremonyId: newCeremony(options.challenge), options };
}

export async function loginVerify(ceremonyId: string, response: AuthenticationResponseJSON): Promise<string> {
  const ceremony = takeCeremony(ceremonyId);
  if (!ceremony) throw new Error("ceremony expired — try again");
  const cred = passkeys.find((p) => p.id === response.id);
  if (!cred) throw new Error("unknown passkey");
  const { verified, authenticationInfo } = await verifyAuthenticationResponse({
    response,
    expectedChallenge: ceremony.challenge,
    expectedOrigin: config.origin,
    expectedRPID: config.rpId,
    credential: {
      id: cred.id,
      publicKey: new Uint8Array(Buffer.from(cred.publicKey, "base64url")),
      counter: cred.counter,
      transports: cred.transports,
    },
  });
  if (!verified) throw new Error("passkey verification failed");
  cred.counter = authenticationInfo.newCounter;
  save();
  return cred.username;
}

export function listPasskeys(username: string) {
  return passkeys.filter((p) => p.username === username).map(({ publicKey: _pk, ...p }) => p);
}

export function deletePasskey(username: string, id: string) {
  const idx = passkeys.findIndex((p) => p.username === username && p.id === id);
  if (idx === -1) throw new Error("no such passkey");
  passkeys.splice(idx, 1);
  save();
}
