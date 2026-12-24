import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { existsSync, readFileSync } from "node:fs";

// Short commit hash of the tree being built. Read from .git directly: the
// Docker build stage has no git binary, but COPY . . brings the checkout's
// .git along (deploy-stack.yml clones main into the build context).
function commit(): string {
  try {
    const head = readFileSync(".git/HEAD", "utf8").trim();
    if (!head.startsWith("ref: ")) return head.slice(0, 7);
    const ref = head.slice(5);
    if (existsSync(`.git/${ref}`)) return readFileSync(`.git/${ref}`, "utf8").trim().slice(0, 7);
    const packed = readFileSync(".git/packed-refs", "utf8").split("\n").find((l) => l.endsWith(` ${ref}`));
    return packed ? packed.slice(0, 7) : "unknown";
  } catch {
    return "unknown";
  }
}

export default defineConfig({
  plugins: [react()],
  build: {
    // Vite's default target (es2020) makes esbuild lower `x ||= {}`, and
    // esbuild 0.25 drops the `let` while doing it: xterm's requestMode became
    // `(void 0||(s={}))`, a ReferenceError in strict mode that killed xterm's
    // write loop the first time vim sent DECRQM (ESC[?12$p). Every browser
    // in use supports ES2021, so leave logical assignment alone.
    target: ["es2021", "safari16", "chrome100", "firefox100"],
  },
  // Shown in the nav footer so a stale PWA bundle is obvious.
  define: {
    __BUILD__: JSON.stringify(
      new Date().toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }),
    ),
    __COMMIT__: JSON.stringify(commit()),
  },
  server: {
    proxy: {
      "/api": "http://localhost:8893",
      "/ws": { target: "ws://localhost:8893", ws: true },
    },
  },
});
