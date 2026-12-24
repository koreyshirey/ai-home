// Service routes: a narrow machine-to-hub API for headless clients that start
// and drive sessions with nobody at a browser. First user: the trading desk's
// orchestrator (the design notes), which runs each
// desk role as a hosted session so it uses the machine's Claude and ChatGPT logins.
//
// Who may call them is central auth's job (the sso plugin): a kat_ token minted
// for app "ai", checked by centralService in server/centralAuth.ts. What a
// service may call is this hub's: only the routes below; everything else
// still needs a signed-in person. Sessions a service starts are unattended.
//
// A service is an app (the design notes): every request it makes runs in
// its own store, so it can only ever see and drive its own sessions, and
// none of them reach the owner's archive. /api/apps/<its name>/… is the routes'
// canonical form; the bare /api/sessions/… form (#580) means the same thing.
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const APP = "[a-z0-9][a-z0-9-]{0,39}";
const ROUTES: [string, string][] = [
  ["POST", "/sessions/new"],
  ["POST", `/sessions/${UUID}/send`],
  ["POST", `/sessions/${UUID}/stop`],
  ["POST", `/sessions/${UUID}/interrupt`],
  ["GET", `/sessions/${UUID}`],
  ["GET", `/sessions/${UUID}/messages`],
];
const PATTERNS: [string, RegExp][] = ROUTES.map(([m, p]) => [m, new RegExp(`^/api(?:/apps/(${APP}))?${p}$`)]);

/** Whether a service may call this route at all (its own app's, or the bare form). */
export function serviceRouteAllowed(method: string, path: string): boolean {
  return PATTERNS.some(([m, re]) => m === method && re.test(path));
}

/** The app a service may act as on this path: its own name, and only on its own /api/apps/<name>/. */
export function serviceApp(service: string, path: string): string | null {
  const m = /^\/api\/apps\/([^/]+)\//.exec(path);
  if (m && m[1] !== service) return null;
  return service;
}
