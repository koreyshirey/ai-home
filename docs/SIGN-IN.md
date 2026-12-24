# Signing in

There are two separate sign-ins, and they protect different things:

1. **You → AI Home.** Your account on the hub: who may open the app. Password
   and passkeys, optionally a central SSO.
2. **Each machine → a model subscription.** The Claude Code and Codex logins
   on the machine where the agent runs. Sessions on that machine use them.
   AI Home never sees these credentials; they stay in the CLIs' own files on
   that machine.

## 1. Signing in to AI Home

### First run: create your account

Open the app. On a fresh hub it says **First run: create your account** and
asks for a **setup code**: the hub prints it in its log, so only someone with
access to the server can claim the account.

```sh
docker logs ai-home 2>&1 | grep "setup code"
# [setup] no account yet. Open the app and enter this setup code: K7QX-M2PA-9TRD
```

Enter the code, a username, a display name and a password of at least 8
characters, then **Create account**. To skip this, set `AIHOME_ADMIN_USER` and
`AIHOME_ADMIN_PASSWORD` in `.env` and the account is created at start;
or sign in with OpenID Connect (below), whose first allowed sign-in creates it. AI Home has a single account, and creating it closes
the setup page for good. The display name is how AI Home refers to you in
briefs it writes into sessions (you can override it with `owner` in the
config file).

**Forgot the password?** Stop the hub and delete the users file in the data
directory (`users.json`); the next start prints a new setup code. Sessions and
the archive are kept. Re-create the account with the same username.

### Passkeys (recommended)

A passkey lets you sign in with Face ID, Touch ID, Windows Hello or a
security key, and it works well on a phone.

1. Sign in with your password on the device.
2. At the bottom of the sidebar, choose **add passkey** and confirm with the
   device.
3. Next time, the sign-in page asks for the passkey right away (or choose
   **Use passkey**).

Passkeys are tied to the hub's hostname (`AIHOME_RP_ID`) and need HTTPS,
except on `localhost`. If you change the hostname, add the passkeys again.
The password always keeps working as a fallback.

You stay signed in on a device for 90 days (`AIHOME_SESSION_DAYS`).

### OpenID Connect (optional)

Sign in through your identity provider: Authentik, Authelia, Keycloak,
Pocket ID, Zitadel, Google and anything else that speaks OpenID Connect. The
password and passkeys keep working alongside it.

1. At the provider, create an OAuth2/OpenID client (confidential, or public
   with PKCE). Redirect URI: `https://<your AI Home host>/auth/oidc/callback`.
   Scopes: `openid email profile` (plus `groups` if you allow by group).
2. In AI Home, **Settings → Plugins → OpenID Connect sign-in**: switch it on,
   then enter the issuer URL, client ID and secret, and who may get in:
   **Allowed users** (emails or subject ids) and/or **Allowed groups**. Or
   set `AIHOME_OIDC_ISSUER`, `AIHOME_OIDC_CLIENT_ID`,
   `AIHOME_OIDC_CLIENT_SECRET` and `AIHOME_OIDC_ALLOWED_USERS` in
   `.env` (next to the compose file).
3. Sign out. The sign-in page now has your button (label in the plugin).

Everyone allowed signs in as the one AI Home account. Someone not on the
lists sees a refusal naming the email the provider sent. If the button sends
you back with an error, check the hub's log (`[oidc] …`): most often the
redirect URI doesn't match, or `AIHOME_ORIGIN` / `AIHOME_RP_ID` isn't the URL
you open.

### Central sign-in (optional)

If you run a separate auth service that signs its answers, the hub can accept
its session as an extra way in, while the password and passkeys keep
working. Set `AIHOME_AUTH_KEY`, `AIHOME_AUTH_URL` and `centralAuth` in the
config file ([CONFIGURATION.md](CONFIGURATION.md#central-sign-in)); the
sign-in page then shows a button with your label. Most people do not need
this.

## 2. Signing a machine in to Claude or Codex

Sessions run under each machine's own subscription login: Claude Pro/Max for
Claude, a ChatGPT plan with Codex for Codex. Everything is in one place:
**Settings → Accounts**, which lists every machine with its Claude and Codex
status and a **Sign in** button for each. The same sheets open from:

- a session whose turn failed on a lapsed login: **Sign in on <machine>**
  under the error;
- the push you get when a machine's Claude login breaks;
- the red **sign in** badge next to a machine in the sidebar.

Credentials are written by the CLIs on the machine itself
(`~/.claude/.credentials.json` or the macOS Keychain, `~/.codex/auth.json`).
The hub never sees them. No agent restart is needed: new and resumed sessions
use the new login.

### Claude

1. **Sign in**. The agent runs `claude auth login` on the machine.
2. **Open sign-in page**, sign in with your Claude account and approve. The
   page shows a code.
3. Paste the code into the sheet and **Submit**. It says **Signed in**.
4. Optional: **Test login** sends one tiny request through the new login.

AI Home uses the subscription login only: it removes `ANTHROPIC_API_KEY` from
sessions on purpose, so API billing is never used by accident.

### Codex

1. **Sign in with ChatGPT**. The agent runs `codex login --device-auth`.
2. Open the link it shows (any device), sign in, and enter the one-time code.
3. The sheet finishes by itself: **Signed in**. The machine's model list
   updates for your plan.

### On the machine instead

A terminal works too, as the user the agent runs as:
`claude auth login` (or `claude`, then `/login`), and `codex login`
(`--device-auth` on a headless box). Check with `claude auth status` and
`codex login status`.

### Default harness

**Settings → Accounts → New sessions start with** picks Claude or Codex for
New session. You can still choose any model there.

## Using both

A machine can be signed in to both. Each session picks its provider when you
start it (the **model** list in New session is grouped by provider) and
keeps it for life; switching the model of a running session lists only its
own provider's models. The archive, search and Usage page cover both.

## What the hub can and cannot see

- The hub stores transcripts, which include whatever the session read and
  wrote. It never receives a Claude or ChatGPT token: sign-in codes go from
  your browser to the machine, and credentials are written by the CLIs
  themselves.
- The Usage page's plan limits are read by the agent on the machine, using
  the local login, from Anthropic and OpenAI directly; only the numbers go to
  the hub.
- Pruning a transcript (after `AIHOME_RETENTION_DAYS`) uses one small Haiku
  call on a connected machine to write its summary.
