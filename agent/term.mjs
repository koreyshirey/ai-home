// Shell terminals for the AI Home right pane: a PTY per open tab, bytes
// relayed base64 over the agent websocket. Runs as the agent's user in its session folder
// (or the cwd the browser asked for), login shell so PATH and aliases match
// a real terminal.
import { createRequire } from "node:module";
import { existsSync } from "node:fs";

const require = createRequire(import.meta.url);
let pty = null;
try {
  pty = require("node-pty");
} catch (e) {
  pty = null;
  console.error("ai-home-agent: node-pty unavailable, terminals disabled:", e.message);
}

export function termsAvailable() {
  return !!pty;
}

/** node-pty, or null where it failed to load (shared with claude-auth.mjs). */
export function getPty() {
  return pty;
}

export function createTerms({ send, log, defaultCwd }) {
  const terms = new Map();

  function open({ termId, cols = 80, rows = 24, cwd }) {
    if (!pty) return send({ t: "term.exit", termId, code: -1, error: "node-pty unavailable on this machine" });
    if (terms.has(termId)) return;
    const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
    const dir = cwd && existsSync(cwd) ? cwd : defaultCwd;
    let p;
    try {
      p = pty.spawn(shell, ["-l"], {
        name: "xterm-256color",
        cols: Math.max(10, cols | 0),
        rows: Math.max(4, rows | 0),
        cwd: dir,
        env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", AIHOME_TERMINAL: "1" },
      });
    } catch (e) {
      return send({ t: "term.exit", termId, code: -1, error: String(e.message ?? e) });
    }
    terms.set(termId, p);
    log(`term ${termId.slice(0, 8)}: opened ${shell} in ${dir} (${cols}x${rows})`);
    p.onData((d) => {
      try {
        send({ t: "term.data", termId, data: Buffer.from(d, "utf8").toString("base64") });
      } catch {}
    });
    p.onExit(({ exitCode }) => {
      terms.delete(termId);
      log(`term ${termId.slice(0, 8)}: exited ${exitCode}`);
      try {
        send({ t: "term.exit", termId, code: exitCode });
      } catch {}
    });
  }

  function write({ termId, data }) {
    const p = terms.get(termId);
    if (p) p.write(Buffer.from(String(data ?? ""), "base64").toString("utf8"));
  }

  function resize({ termId, cols, rows }) {
    const p = terms.get(termId);
    if (p && cols > 0 && rows > 0) {
      try {
        p.resize(cols | 0, rows | 0);
      } catch {}
    }
  }

  function close({ termId }) {
    const p = terms.get(termId);
    if (!p) return;
    terms.delete(termId);
    try {
      p.kill();
    } catch {}
  }

  function closeAll() {
    for (const id of [...terms.keys()]) close({ termId: id });
  }

  return { open, write, resize, close, closeAll, size: () => terms.size };
}
