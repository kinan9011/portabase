#!/usr/bin/env bash
# W03 / W29a (Arcane v3) LAB ONLY: pair a second ("remote") Arcane environment with the lab manager so spike.sh can verify
# remote-environment behaviour. v3 has no direct mode: the agent ENROLLS with a one-use enrollment token and dials OUT to the
# manager over a tunnel; the agent publishes no port. Uses the LAB admin session for the writes Arcane needs (mint the
# enrollment token, start the agent with it, name the environment) - lab setup, never a fork capability. The token goes only
# through the process environment of `docker compose`; it is never written to a file or printed. Re-run to re-pair.
# `lab.sh reset` removes everything.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; LAB="$HERE/.."
ARC="${ARCANE_URL:-http://127.0.0.1:13552}"; API="$ARC/api"
case "$ARC" in http://127.0.0.1:*|http://localhost:*|http://\[::1\]:*) ;; *) echo "refusing: loopback lab address only" >&2; exit 2 ;; esac
bash "$HERE/lab-admin.sh" >/dev/null
J=(-sS --max-time 20 -H 'Content-Type: application/json')
login_body() { jq -n --arg u "${LAB_ARCANE_ADMIN_USER:-arcane}" --arg p "${LAB_ARCANE_ADMIN_PASSWORD:-Arcane-Lab-Admin-1!}" '{username:$u,password:$p}'; }
TOK=""
for _ in 1 2; do
  TOK=$(curl "${J[@]}" --data "$(login_body)" "$API/auth/login" | jq -r '.data.token // empty')
  [ -n "$TOK" ] && break; sleep 61 # login is rate limited (429 + Retry-After 60)
done
[ -n "$TOK" ] || { echo "lab admin login failed" >&2; exit 1; }
A=(-H "Authorization: Bearer $TOK")
agents() { curl "${J[@]}" "${A[@]}" "$API/agents?limit=100"; }

# stale remote environments from an earlier run
for id in $(agents | jq -r '.data[] | select(.name=="forklab-remote") | .id'); do
  curl "${J[@]}" "${A[@]}" -X DELETE "$API/agents/$id" >/dev/null
done
BEFORE=$(agents | jq -c '[.data[].id]')

ENR=$(curl "${J[@]}" "${A[@]}" --data '{"name":"forklab-remote","maxUses":1}' "$API/enrollment-tokens")
ETOK=$(jq -r '.data.token // empty' <<<"$ENR"); EID=$(jq -r '.data.id // empty' <<<"$ENR")
[ -n "$ETOK" ] || { echo "enrollment token mint failed" >&2; exit 1; }
LAB_ARCANE_AGENT_TOKEN="$ETOK" docker compose --env-file "$LAB/.env.lab" -f "$LAB/compose.arcane.yml" --profile arcane-agent up -d --force-recreate arcane-agent >/dev/null
unset ETOK ENR

for _ in $(seq 1 45); do
  NEW=$(agents | jq -c --argjson b "$BEFORE" '[.data[] | select(.id as $i | $b | index($i) | not) | select(.status=="online")][0] // empty')
  if [ -n "$NEW" ]; then
    id=$(jq -r .id <<<"$NEW")
    if [ "$(jq -r .name <<<"$NEW")" != forklab-remote ]; then # the agent registers under its hostname: name the environment
      curl "${J[@]}" "${A[@]}" -X PATCH --data '{"name":"forklab-remote"}' "$API/agents/$id" >/dev/null
    fi
    [ -n "$EID" ] && curl "${J[@]}" "${A[@]}" -X DELETE "$API/enrollment-tokens/$EID" >/dev/null 2>&1 || true
    echo "forklab-remote online"; exit 0
  fi
  sleep 2
done
echo "forklab-remote did not come online (docker logs forklab-arcane-agent)" >&2; exit 1
