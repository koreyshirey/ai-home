// First run: nobody may claim the account just by reaching the port first.
//
// With no account yet, one of:
//   - AIHOME_ADMIN_USER + AIHOME_ADMIN_PASSWORD (or AIHOME_ADMIN_PASSWORD_FILE)
//     [+ AIHOME_ADMIN_NAME]: the account is created at boot;
//   - otherwise the setup page asks for a one-time code the hub prints in its
//     log (`docker logs ai-home`). AIHOME_SETUP_CODE fixes the code (scripts).
//   - an allowed OIDC sign-in (oidc plugin) may also create the account.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import config from "./config";
import { createUser, hasUsers } from "./auth";

const FILE = () => join(config.dataDir, "setup-code");
let code: string | null = null;

function newCode(): string {
  const a = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const b = randomBytes(12);
  const s = [...b].map((x) => a[x % a.length]).join("");
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

export async function initFirstRun(): Promise<void> {
  if (hasUsers()) return clearSetupCode();
  const env = process.env;
  if (env.AIHOME_ADMIN_USER) {
    let pw = env.AIHOME_ADMIN_PASSWORD ?? "";
    if (!pw && env.AIHOME_ADMIN_PASSWORD_FILE) {
      try {
        pw = readFileSync(env.AIHOME_ADMIN_PASSWORD_FILE, "utf8").trim();
      } catch (e) {
        console.error(`[setup] AIHOME_ADMIN_PASSWORD_FILE: ${(e as Error).message}`);
      }
    }
    try {
      await createUser(env.AIHOME_ADMIN_USER, pw, env.AIHOME_ADMIN_NAME ?? "");
      console.log(`[setup] created the account ${env.AIHOME_ADMIN_USER} from AIHOME_ADMIN_USER`);
      return clearSetupCode();
    } catch (e) {
      console.error(`[setup] AIHOME_ADMIN_USER: ${(e as Error).message}; falling back to a setup code`);
    }
  }
  code = env.AIHOME_SETUP_CODE?.trim() || (existsSync(FILE()) ? readFileSync(FILE(), "utf8").trim() : "") || newCode();
  if (!env.AIHOME_SETUP_CODE) writeFileSync(FILE(), code, { mode: 0o600 });
  console.log(`[setup] no account yet. Open the app and enter this setup code: ${code}`);
}

/** Does `given` match the current setup code? */
export function checkSetupCode(given: unknown): boolean {
  if (!code || typeof given !== "string") return false;
  const a = Buffer.from(given.trim().toUpperCase()), b = Buffer.from(code.toUpperCase());
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The account exists: the code is spent. */
export function clearSetupCode(): void {
  code = null;
  rmSync(FILE(), { force: true });
}

/** A password nobody knows, for an account created by an OIDC sign-in (passkeys and OIDC still work). */
export function randomPassword(): string {
  return randomBytes(24).toString("base64url");
}
