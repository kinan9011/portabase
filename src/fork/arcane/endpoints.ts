/**
 * EVERY request the Arcane client can make (W05; Arcane v3 paths since W29a). GET only — there is no `method` field on purpose; the transport itself
 * only issues GET. `cap` = capability id in `dev/fork-lab/arcane/capability-map.json`; `tier` 1 = in the list-only minimum
 * key, 2 = opt-in (`projects:read`). v3 serves environments as `/agents` (the capability ids keep the v2 names). The contract test proves each entry exists in the pinned OpenAPI as a GET with the
 * same path template and the permission recorded in the capability map. Forbidden endpoints (`containers/{id}`,
 * `volumes/{name}`, `workspace/file`, anything POST) are absent and a test asserts they cannot be built.
 */
/** The Arcane release whose OpenAPI the endpoint table was verified against (`openapi.v3.1.1.json`); not a gate. */
export const ARCANE_SPEC_VERSION = "3.1.1";
/** The Manager major version the fork talks to (v2 is dropped: its paths no longer exist in v3). */
export const ARCANE_SUPPORTED_MAJOR = 3;
/** sha256 of the pinned OpenAPI document (`dev/fork-lab/arcane/openapi.v3.1.1.json.sha256`, test-checked); recorded in every inventory (`source.openapi_sha256`). */
export const ARCANE_OPENAPI_SHA256 = "e760c3a427f1f12dc2d00279d624ad4d8a7d048e6b03661045f73ba7dfb13a08";
/** `3.1.1` / `v3.2.0` → true; `2.17.3`, `4.0.0`, `""`, `abc` → false. ponytail: major-only gate; the contract test against the committed spec is the real guard. Re-spike on every minor. */
export function isSupportedArcaneVersion(version: string | null | undefined): boolean {
    const m = /^v?(\d+)\./i.exec((version ?? "").trim());
    return m !== null && Number(m[1]) === ARCANE_SUPPORTED_MAJOR;
}
export const API_PREFIX = "/api";
export const PAGE_LIMIT = 100;
export const MAX_PAGES = 100;

export const ENDPOINTS = {
    version: {template: "/version", cap: "version", tier: 1},
    health: {template: "/health", cap: "health", tier: 1},
    ownKeys: {template: "/auth/me/apikeys", cap: "auth.me.api-keys", tier: 1},
    environments: {template: "/agents", cap: "environments.list", tier: 1},
    projects: {template: "/agents/{id}/projects", cap: "projects.list", tier: 1},
    projectCompose: {template: "/agents/{id}/projects/{projectId}/compose", cap: "projects.compose", tier: 2},
    containers: {template: "/agents/{id}/containers", cap: "containers.list", tier: 1},
    volumes: {template: "/agents/{id}/volumes", cap: "volumes.list", tier: 1},
    networks: {template: "/agents/{id}/networks", cap: "networks.list", tier: 1},
    images: {template: "/agents/{id}/images", cap: "images.list", tier: 1},
} as const satisfies Record<string, {template: string; cap: string; tier: 1 | 2}>;
export type EndpointName = keyof typeof ENDPOINTS;

/** Arcane ids are UUIDs or small ints (`0` = local); anything else could smuggle path segments. */
export const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function endpointPath(name: EndpointName, ids: {id?: string; projectId?: string} = {}): string {
    let p: string = ENDPOINTS[name].template;
    for (const [k, v] of Object.entries(ids)) {
        if (v === undefined) continue;
        if (!SAFE_ID.test(v)) throw new Error("invalid identifier");
        p = p.replace(`{${k}}`, v);
    }
    if (p.includes("{")) throw new Error("missing identifier");
    return `${API_PREFIX}${p}`;
}

/** The minimum key (ADR-002 A2): global `environments:list`; per allowed environment these env-scoped list permissions. */
export const GLOBAL_MINIMUM = ["environments:list"] as const;
export const ENV_MINIMUM = ["projects:list", "containers:list", "volumes:list", "networks:list", "images:list"] as const;
export const TIER2_PERMISSION = "projects:read";
