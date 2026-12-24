#!/usr/bin/env bash
# Regenerate docs/images/*.png from made-up data (seed.py): a scratch hub on
# :8898 and two agents, all in a temp dir, stopped by pid on exit.
#   PLAYWRIGHT=/path/to/node_modules/playwright bash scripts/demo/screenshots.sh
set -eu
cd "$(dirname "$0")/../.."
export PATH="$HOME/.bun/bin:$PATH"
D=$(mktemp -d); H=http://127.0.0.1:8898; PIDS=()
trap 'kill "${PIDS[@]}" 2>/dev/null; rm -rf "$D"' EXIT
bun run build >/dev/null
python3 scripts/demo/seed.py "$D/homes" >/dev/null
mkdir -p "$D/hub"
echo '{"owner":"Sam","repoEfforts":{"storefront":"Shop","mobile-app":"Mobile","data-pipeline":"Data","docs-site":"Docs","infra":"Infra"}}' > "$D/hub/config.json"
AIHOME_PORT=8898 AIHOME_DATA_DIR="$D/hub" AIHOME_AGENT_TOKEN=demo AIHOME_SETUP_CODE=DEMO AIHOME_TZ=America/New_York bun run server/index.ts > "$D/hub.log" 2>&1 & PIDS+=($!)
sleep 3
curl -s -c "$D/cj" -H 'content-type: application/json' -d '{"username":"demo","password":"demo-password","displayName":"Sam","code":"DEMO"}' $H/api/setup >/dev/null
j() { curl -s -b "$D/cj" -H 'content-type: application/json' "$@" >/dev/null; }
j -X PUT -d '{"text":"Prefer small, reviewed commits. Run the tests before saying something works."}' $H/api/settings/prompt
j -X POST -d '{"name":"release-notes","description":"Draft release notes from merged pull requests","body":"1. List merged PRs since the last tag.\n2. Group them by user-facing change."}' $H/api/settings/skills
j -X POST -d '{"name":"db-readonly","description":"Query the shop database without writing to it","body":"Use the postgres MCP server. Only SELECT. Never run migrations from a session."}' $H/api/settings/skills
j -X POST -d '{"name":"postgres","transport":"stdio","command":"npx","args":["-y","@modelcontextprotocol/server-postgres","postgres://localhost/shop"]}' $H/api/settings/mcp
for m in workstation build-server; do
  mkdir -p "$D/homes/$m/projects"
  AIHOME_HUB_URL=ws://127.0.0.1:8898/ws/agent AIHOME_AGENT_TOKEN=demo AIHOME_MACHINE=$m AIHOME_SESSION_CWD="$D/homes/$m/projects" \
    CLAUDE_CONFIG_DIR="$D/homes/$m/.claude" CODEX_HOME="$D/homes/$m/.codex" node agent/agent.mjs > "$D/$m.log" 2>&1 & PIDS+=($!)
done
sleep 12
mkdir -p docs/images
node scripts/demo/capture.mjs $H docs/images
