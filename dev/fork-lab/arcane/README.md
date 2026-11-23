# Arcane API spike (W03, Arcane v3.1.1 since W29a)

Disposable lab only: the lab Arcane manager on `127.0.0.1:13552`, synthetic demo stack, no real credentials.
Findings, capability table and decisions: ADR-002 in the project vault (`ADR/ADR-002-arcane-compat.md`).

| File | What |
|---|---|
| `openapi.v<ver>.json` + `.sha256` | spec exactly as served by `/api/openapi.json` (key-sorted, compact). Bump = rerun `spike.sh`, then `scripts/fork/arcane-openapi-diff.sh <old> <new>` |
| `capability-map.json` | capability → method, path, exact permission, tier (1 minimum / 2 opt-in / never / unused), pagination, response schema, proof. Checked against the spec by `src/fork/__tests__/unit/arcane-spike.test.ts` |
| `permission-catalogue.json` | every permission the server recognises (from `/roles/permissions`; v3 also has the offline `arcane permissions` command) |
| `permission-matrix.json` | per single permission: which GET endpoints answer 200 (observed) |
| `spike-results.json` | capability runs, exposure probes (booleans only), 401/403/429 probes, `v3_facts` (raw `/version` body, max honoured `limit`, `totalItems` per list incl. `includeTotal`) |
| `fixtures-provenance.json` | per fixture: lab-captured v3.1.1 response + the projection/scrub applied (none is spec-derived or hand-written) |
| `lab-admin.sh` | LAB ONLY: v3 has no `arcane/arcane-admin` default (random first-run password, forced change, policy >= 12 chars with upper/lower/digit/symbol); reads the initial password from the lab container and sets `LAB_ARCANE_ADMIN_PASSWORD` (default: a synthetic lab constant). Never a default for a real server |
| `fixtures/` (moved in W05 to `src/fork/arcane/__fixtures__/`; `spike.sh` still writes `fixtures/` here when re-run: copy over, then re-run the W05 contract tests) | scrubbed payloads of `forklab-*` resources only |

## Run
```
cd dev/fork-lab && ./lab.sh up          # Arcane + demo stack (demo-stack is mounted under /app/data/projects)
bash arcane/remote-env.sh               # optional: pair a remote Arcane environment: mints a one-use enrollment token, the v3 agent enrolls and tunnels OUT (no agent port; token never on disk)
bash arcane/spike.sh                    # ~3 min (burst probes); rewrites this directory (remote_environment = unverified without the line above)
```
Needs bash, curl, jq. Arcane rate-limits `/auth/login` (429 + `Retry-After: 60` after ~5 attempts per minute, successes
count): the script waits once; do not run it twice within a minute.

## Rules the script enforces
- loopback `ARCANE_URL` only (exit 2 otherwise, no bypass);
- the LAB admin session is used only to mint/delete scoped API keys and read the permission catalogue (`admin_call`);
  every capability call is `api_get` = `GET` with `X-API-Key` of a scoped key;
- the only non-GET request is one deliberate negative probe (POST with the read-only key must be 403);
- exposure probes record booleans/status only, never the lab secret value; fixtures are filtered to `forklab-*`
  resources and scrubbed (paths, IPs, MACs, long ids, `$schema`, service environment); the unit test re-checks;
- every key it creates is deleted on exit.
