// Which "repo" a path names, from the folder layout in config (projectsDir,
// pathRepos). Shared by the transcript indexer and anything that maps a cwd.
import config from "./config";

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// A home prefix: ~, $HOME, or any /Users/<name> or /home/<name>.
const HOME = String.raw`(?:~|\$HOME|/Users/[^/\s"']+|/home/[^/\s"']+)`;
// A workspace path (<projectsDir>/.ws/<id>/<repo>/…) names <repo>, not ".ws" (the design notes).
const PROJ = `${esc(config.projectsDir)}/(?:\\.ws/[a-z0-9-]+/)?([A-Za-z0-9_][A-Za-z0-9_.-]*)`;

const PROJECT_RE = new RegExp(`${HOME}/${PROJ}`, "g");
const PROJECT_CWD_RE = new RegExp(`/${PROJ}`);
const PATH_REPOS = Object.entries(config.pathRepos).map(([name, rel]) => {
  const p = esc(rel.replace(/^~\//, "").replace(/\/$/, ""));
  return { name, inText: new RegExp(`${HOME}/${p}(?:/|$|["'\\s])`), inCwd: new RegExp(`/${p}(?:/|$)`) };
});

/** Repos named by home paths in free text (tool inputs, commands). */
export function reposIn(s: string): string[] {
  const out = new Set<string>();
  for (const m of s.matchAll(PROJECT_RE)) if (!m[1].includes(".")) out.add(m[1]);
  for (const r of PATH_REPOS) if (r.inText.test(s)) out.add(r.name);
  return [...out];
}

/** The repo a working directory is in, if any. */
export function repoOfCwd(cwd: string | null): string | null {
  if (!cwd) return null;
  const m = cwd.match(PROJECT_CWD_RE);
  if (m) return m[1];
  return PATH_REPOS.find((r) => r.inCwd.test(cwd))?.name ?? null;
}

/** Repos that never decide a session's primary repo. */
export const metaRepos = new Set(config.metaRepos);
