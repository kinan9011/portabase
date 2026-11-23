#!/usr/bin/env bash
# W29a LAB ONLY: make the lab Arcane admin usable with a KNOWN password (Arcane v3 has no arcane/arcane-admin default).
# v3 creates user `arcane` with a random password in /app/data/initial-admin-password and forces a change on first login.
# This reads that file from the lab container (docker cp), changes the password to LAB_ARCANE_ADMIN_PASSWORD and exits.
# Idempotent: if the lab password already works it does nothing. Passwords are never printed or written anywhere.
# The default below is a synthetic LAB constant (loopback lab only). It is NOT a default for any real Arcane server:
# real servers get their own password and scoped keys (scripts/fork/arcane/create-discovery-key.sh).
set -euo pipefail
ARC="${ARCANE_URL:-http://127.0.0.1:13552}"; API="$ARC/api"
case "$ARC" in http://127.0.0.1:*|http://localhost:*|http://\[::1\]:*) ;; *) echo "refusing: loopback lab address only" >&2; exit 2 ;; esac
USER_="${LAB_ARCANE_ADMIN_USER:-arcane}"
PASS="${LAB_ARCANE_ADMIN_PASSWORD:-Arcane-Lab-Admin-1!}"
CONTAINER="${LAB_ARCANE_CONTAINER:-forklab-arcane}"
J=(-sS --max-time 20 -H 'Content-Type: application/json')

login() { # password -> sets TOKEN (empty on failure); waits once on a 429
  local r
  for _ in 1 2; do
    r=$(curl "${J[@]}" -D "$TMPH" --data "$(jq -n --arg u "$USER_" --arg p "$1" '{username:$u,password:$p}')" "$API/auth/login" || true)
    TOKEN=$(jq -r '.data.token // empty' <<<"$r" 2>/dev/null || true)
    CHANGE=$(jq -r '.data.user.requiresPasswordChange // false' <<<"$r" 2>/dev/null || true)
    [ -n "$TOKEN" ] && return 0
    if grep -qi '^HTTP/[0-9.]* 429' "$TMPH"; then sleep "$(awk 'tolower($1)=="retry-after:"{print $2}' "$TMPH" | tr -d '\r' | head -1)"; else return 1; fi
  done
  return 1
}
TMPH=$(mktemp); trap 'rm -f "$TMPH"' EXIT
TOKEN=""; CHANGE=false
if login "$PASS" && [ "$CHANGE" = false ]; then echo "lab admin ready"; exit 0; fi

INIT=$(docker cp "$CONTAINER:/app/data/initial-admin-password" - 2>/dev/null | tar -xO 2>/dev/null | head -n1 | tr -d '\r\n') || true
[ -n "$INIT" ] || { echo "lab admin login failed and no initial-admin-password in $CONTAINER (reset the lab: lab.sh reset)" >&2; exit 1; }
login "$INIT" || { echo "initial admin password rejected" >&2; exit 1; }
code=$(curl "${J[@]}" -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" --data "$(jq -n --arg c "$INIT" --arg n "$PASS" '{currentPassword:$c,newPassword:$n}')" "$API/auth/password")
unset INIT
[ "$code" = 200 ] || { echo "password change failed (HTTP $code; policy: >=12 chars, upper, lower, digit, symbol)" >&2; exit 1; }
login "$PASS" && [ "$CHANGE" = false ] || { echo "lab admin login failed after the password change" >&2; exit 1; }
echo "lab admin ready"
