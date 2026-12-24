#!/usr/bin/env python3
"""Write made-up Claude Code transcripts for README screenshots.

  python3 scripts/demo/seed.py <fake HOME>

Creates <HOME>/<machine>/.claude/projects/<slug>/<id>.jsonl for two machines.
Nothing here is real data: never take screenshots of a real archive.
"""
import json, os, sys, uuid, datetime as dt

HOME = sys.argv[1]
NOW = dt.datetime.now(dt.timezone.utc)

def ts(mins_ago):
    return (NOW - dt.timedelta(minutes=mins_ago)).isoformat().replace("+00:00", "Z")

def session(machine, repo, title, mins_ago, turns, model="claude-opus-5-5"):
    sid = str(uuid.uuid4())
    cwd = f"/home/demo/projects/{repo}"
    slug = cwd.replace("/", "-")
    d = os.path.join(HOME, machine, ".claude", "projects", slug)
    os.makedirs(d, exist_ok=True)
    lines, parent, t = [], None, mins_ago
    base = {"sessionId": sid, "cwd": cwd, "entrypoint": "cli", "userType": "external", "isSidechain": False, "version": "2.5.0"}
    def add(kind, message, **extra):
        nonlocal parent, t
        u = str(uuid.uuid4())
        lines.append({**base, "type": kind, "uuid": u, "parentUuid": parent, "timestamp": ts(t), "message": message, **extra})
        parent = u
        t -= 1
    for turn in turns:
        add("user", {"role": "user", "content": turn["ask"]})
        for step in turn.get("tools", []):
            tid = "toolu_" + uuid.uuid4().hex[:20]
            add("assistant", {"model": model, "id": "msg_" + uuid.uuid4().hex[:20], "type": "message", "role": "assistant",
                              "content": [{"type": "tool_use", "id": tid, "name": step["name"], "input": step["input"]}],
                              "stop_reason": "tool_use", "usage": {"input_tokens": 3200, "output_tokens": 2400, "cache_read_input_tokens": 182000, "cache_creation_input_tokens": 9000}})
            add("user", {"role": "user", "content": [{"type": "tool_result", "tool_use_id": tid, "content": step["result"]}]})
        add("assistant", {"model": model, "id": "msg_" + uuid.uuid4().hex[:20], "type": "message", "role": "assistant",
                          "content": [{"type": "text", "text": turn["reply"]}], "stop_reason": "end_turn",
                          "usage": {"input_tokens": 2900, "output_tokens": 6400, "cache_read_input_tokens": 201000, "cache_creation_input_tokens": 12000}})
    lines.append({"type": "ai-title", "aiTitle": title, "sessionId": sid})
    path = os.path.join(d, sid + ".jsonl")
    with open(path, "w") as f:
        f.write("\n".join(json.dumps(x) for x in lines) + "\n")
    # The file's age is the session's: a fresh mtime reads as "live in a terminal".
    when = (NOW - dt.timedelta(minutes=t + 1)).timestamp()
    os.utime(path, (when, when))
    return sid

session("workstation", "storefront", "Add dark mode to the checkout page", 25, [
    {"ask": "The checkout page ignores the dark theme. Fix it and make sure the totals table is still readable.",
     "tools": [
        {"name": "Grep", "input": {"pattern": "bg-white", "path": "src/checkout"}, "result": "src/checkout/Summary.tsx:14:  <table className=\"bg-white text-zinc-900\">\nsrc/checkout/Pay.tsx:31:  <div className=\"bg-white rounded\">"},
        {"name": "Edit", "input": {"file_path": "/home/demo/projects/storefront/src/checkout/Summary.tsx", "old_string": "<table className=\"bg-white text-zinc-900\">", "new_string": "<table className=\"bg-surface text-fg\">"}, "result": "The file was updated."},
        {"name": "Bash", "input": {"command": "npm test -- checkout", "description": "Run the checkout tests"}, "result": "PASS src/checkout/Summary.test.tsx\nPASS src/checkout/Pay.test.tsx\n\nTests: 14 passed, 14 total"},
     ],
     "reply": "Done. The checkout used hard-coded light colours in two places:\n\n| File | Change |\n|---|---|\n| `Summary.tsx` | totals table now uses the theme's `surface` / `fg` tokens |\n| `Pay.tsx` | card container follows the theme |\n\nAll 14 checkout tests pass. In dark mode the totals keep a 7.1:1 contrast ratio."},
    {"ask": "Nice. Commit it.",
     "tools": [{"name": "Bash", "input": {"command": "git commit -am \"checkout: follow the dark theme\"", "description": "Commit the change"}, "result": "[main 4f2c9a1] checkout: follow the dark theme\n 2 files changed, 4 insertions(+), 4 deletions(-)"}],
     "reply": "Committed as `4f2c9a1` on `main`."},
])
session("workstation", "storefront", "Why is the product search slow?", 190, [
    {"ask": "Search takes 2 seconds on the product page. Find out why.",
     "tools": [{"name": "Read", "input": {"file_path": "/home/demo/projects/storefront/server/search.ts"}, "result": "export async function search(q) {\n  const all = await db.products.findMany();\n  return all.filter(p => p.name.includes(q));\n}"}],
     "reply": "It loads **every product** and filters in memory. With 48 000 products that is the 2 s.\n\nFix: a full-text index and a `LIMIT`. Want me to add the migration?"},
])
session("build-server", "data-pipeline", "Nightly import fails on empty CSV", 600, [
    {"ask": "Last night's import crashed. Look at the logs and fix it.",
     "tools": [{"name": "Bash", "input": {"command": "journalctl -u nightly-import --since yesterday | tail -5", "description": "Read the import log"}, "result": "importer: reading vendors.csv\nTraceback (most recent call last):\n  File \"import.py\", line 88, in parse\nIndexError: list index out of range"}],
     "reply": "The vendor sent an empty `vendors.csv`, and `parse()` assumed a header row. I made an empty file a no-op with a warning, and added a test for it."},
], model="claude-sonnet-5")
session("build-server", "docs-site", "Write release notes for 3.2", 1500, [
    {"ask": "Draft the 3.2 release notes from the merged PRs.", "reply": "## 3.2\n\n- **Dark mode** everywhere, including checkout\n- Search is 40x faster on large catalogs\n- The nightly import tolerates empty files\n\nDraft saved to `docs/releases/3.2.md`."},
])
# Older work, for the archive and the Usage chart.
OLDER = [
    ("workstation", "storefront", "Paginate the order history API"), ("workstation", "storefront", "Fix flaky cart test"),
    ("build-server", "data-pipeline", "Backfill March vendor prices"), ("workstation", "mobile-app", "Push notifications on Android 16"),
    ("build-server", "docs-site", "Move the docs to the new theme"), ("workstation", "mobile-app", "Crash on login with SSO"),
    ("build-server", "data-pipeline", "Speed up the dedupe step"), ("workstation", "storefront", "Gift cards at checkout"),
    ("build-server", "infra", "Rotate the TLS certificates"), ("workstation", "mobile-app", "Offline mode for the catalog"),
    ("build-server", "infra", "Postgres 18 upgrade plan"), ("workstation", "storefront", "Coupon codes are case sensitive"),
]
for i, (m, repo, title) in enumerate(OLDER):
    session(m, repo, title, (2 + i * 1.6) * 24 * 60, [
        {"ask": title + ".", "tools": [{"name": "Bash", "input": {"command": "npm test", "description": "Run the tests"}, "result": "Tests: 31 passed, 31 total"}],
         "reply": "Done, tests pass."}] * (1 + i % 3), model="claude-sonnet-5" if i % 3 == 0 else "claude-opus-5-5")
print("seeded", HOME)
