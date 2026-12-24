#!/usr/bin/env bash
# Local end-to-end test of the hub + one agent on this machine, against a
# scratch data dir and port. Backfills this machine's transcripts, then
# exercises whatever the current phase added. Run from anywhere:
#   bash scripts/local-test.sh [phase4|phase5|phase6]
# It stops only the processes it started (by pid), never a running agent.
set -u
cd "$(dirname "$0")/.."
export PATH="$HOME/.bun/bin:$PATH"
PORT=${AIHOME_TEST_PORT:-8899}
H=http://127.0.0.1:$PORT
D=$(mktemp -d)
J=$D/cj.txt
PROJECTS=${AIHOME_SESSION_CWD:-$HOME/projects}
HUB_PID= AGENT_PID=

cleanup() {
  [[ -n "$AGENT_PID" ]] && kill "$AGENT_PID" 2>/dev/null
  [[ -n "$HUB_PID" ]] && kill "$HUB_PID" 2>/dev/null
}
trap cleanup EXIT

echo "== build"; bun run build 2>&1 | grep -E "built in|error"

echo "== hub + agent (port $PORT, data $D)"
# AIHOME_GIT_DIR: working trees stand in for bare repos.
AIHOME_PORT=$PORT AIHOME_DATA_DIR=$D AIHOME_AGENT_TOKEN=devtoken AIHOME_SETUP_CODE=DEV AIHOME_RP_ID=localhost AIHOME_GIT_DIR=$PROJECTS \
  AIHOME_PROJECTS_DIR=${PROJECTS#$HOME/} bun run server/index.ts > "$D/hub.log" 2>&1 &
HUB_PID=$!
sleep 2
curl -s -c "$J" -H 'content-type: application/json' -d '{"username":"dev","password":"devpassword1","displayName":"Dev","code":"DEV"}' "$H/api/setup" >/dev/null
AIHOME_HUB_URL=ws://127.0.0.1:$PORT/ws/agent AIHOME_AGENT_TOKEN=devtoken AIHOME_MACHINE=localtest AIHOME_SESSION_CWD=$PROJECTS node agent/agent.mjs > "$D/agent.log" 2>&1 &
AGENT_PID=$!
sleep 45
sqlite3 "$D/ai-home.sqlite" "select 'sessions', count(*) from sessions; select 'messages', count(*) from messages;"

if [[ "${1:-}" == "phase4" ]]; then
  echo "== artifacts by kind"
  sqlite3 "$D/ai-home.sqlite" "select kind, count(*), coalesce(sum(length(content)),0)/1048576 as mb from artifacts group by kind order by 2 desc"
  echo "== gallery"
  curl -s -b "$J" "$H/api/artifacts?limit=3" | python3 -c "import json,sys;d=json.load(sys.stdin);[print(' ',a['kind'],a['path'] or a['title'],'|',a['session_name'][:40]) for a in d['artifacts']]"
  AID=$(sqlite3 "$D/ai-home.sqlite" "select id from artifacts where kind='markdown' and version>1 limit 1")
  echo "== versioned markdown $AID"
  curl -s -b "$J" "$H/api/artifacts/$AID" | python3 -c "import json,sys;d=json.load(sys.stdin);a=d['artifact'];print(a['path'],'v',a['version'],'len',len(a['content'] or ''),'| prev v',(d['prev'] or {}).get('version'))"
  IMG=$(sqlite3 "$D/ai-home.sqlite" "select id from artifacts where kind='image' limit 1")
  echo "== image $IMG"
  curl -s -b "$J" "$H/api/artifacts/$IMG" | python3 -c "import json,sys;a=json.load(sys.stdin)['artifact'];print(a['mime'],a['size'],'b64',len(a['content'] or ''))"
  P=$(sqlite3 "$D/ai-home.sqlite" "select path from session_paths where path like '%.png' and path like '$PROJECTS/%' limit 1")
  S=$(sqlite3 "$D/ai-home.sqlite" "select session_id from session_paths where path='$P' limit 1")
  echo "== file fetch via agent: $P"
  curl -s -b "$J" -o "$D/f.png" -w "%{http_code} %{content_type} %{size_download}B\n" "$H/api/sessions/$S/file?path=$(python3 -c 'import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1]))' "$P")"
  file "$D/f.png" | cut -c1-90
  sqlite3 "$D/ai-home.sqlite" "select 'blobs', count(*) from blobs"
fi

if [[ "${1:-}" == "phase5" ]]; then
  echo "== commit scan"; sleep 20
  grep "\[git\]" "$D/hub.log" | tail -2
  sqlite3 "$D/ai-home.sqlite" "select 'commits', count(*), sum(claude) from commits; select 'linked', count(*) from session_commits;"
  echo "== repos"; curl -s -b "$J" "$H/api/git/repos" | python3 -c "import json,sys;[print(' ',r['name'],r['n'],'claude',r['claude']) for r in json.load(sys.stdin)['repos'][:5]]"
  echo "== log (by Claude)"; curl -s -b "$J" "$H/api/git/log?claude=1&limit=3" | python3 -c "import json,sys;[print(' ',c['repo'],c['short'],c['subject'][:50],'| refs',c['refs'],'| sessions',[s['name'] for s in c['sessions']][:1]) for c in json.load(sys.stdin)['commits']]"
  R=$(sqlite3 "$D/ai-home.sqlite" "select repo||' '||sha from session_commits limit 1"); set -- $R
  echo "== detail $1 ${2:0:8}"; curl -s -b "$J" "$H/api/git/commit?repo=$1&sha=$2" | python3 -c "import json,sys;d=json.load(sys.stdin);print(' ',d['commit']['subject'][:60],'| files',len(d['files']),'| first',d['files'][0]['path'] if d['files'] else None,'+%s' % (d['files'][0]['additions'] if d['files'] else 0),'| patch chars',len(d['files'][0]['patch']) if d['files'] else 0)"
  S=$(sqlite3 "$D/ai-home.sqlite" "select session_id from session_commits group by session_id order by count(*) desc limit 1")
  echo "== session $S commits"; curl -s -b "$J" "$H/api/sessions/$S/commits" | python3 -c "import json,sys;cs=json.load(sys.stdin)['commits'];print(' ',len(cs),'commits; first:',cs[0]['repo'],cs[0]['short'],cs[0]['subject'][:50] if cs else '')"
fi

if [[ "${1:-}" == "phase6" ]]; then
  echo "== usage 30d"
  curl -s -b "$J" "$H/api/usage?days=30" | python3 -c "
import json,sys; d=json.load(sys.stdin); t=d['totals']
print(' totals: cost $%.2f calls %d sessions %d turns %d out %d cache_read %d unpriced %d' % (t['cost'],t['calls'],t['sessions'],t['turns'],t['output'],t['cache_read'],t['unpriced_calls']))
print(' days', len(d['days']), 'last', d['days'][-1]['day'], d['days'][-1]['machines'])
print(' by_model', [(r['key'], r['cost']) for r in d['by_model'][:4]])
print(' by_repo', [(r['key'], r['cost']) for r in d['by_repo'][:4]])
print(' by_entry', [(r['key'], r['cost']) for r in d['by_entrypoint'][:4]])
print(' unpriced', d['unpriced_models'])"
  echo "== usage all"
  curl -s -b "$J" "$H/api/usage?days=0" | python3 -c "import json,sys; d=json.load(sys.stdin); t=d['totals']; print(' all-time cost $%.0f, %d days, %d calls' % (t['cost'], len(d['days']), t['calls']))"
fi

echo "== hub errors: $(grep -ci 'error' "$D/hub.log")"
grep -i "error" "$D/hub.log" | head -3 | cut -c1-200
cleanup
rm -rf "$D"
