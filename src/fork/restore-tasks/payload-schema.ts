import {z} from "zod";
import {RESTORE_TASK_PURPOSES} from "@/fork/restore/vocab";

/**
 * Strict payload schemas of the W17-i restore tasks (plan-W17 §4.0). The agent has a Rust mirror (`deny_unknown_fields`); the cross-language vectors
 * pin both sides. Pure module (no I/O). Payloads travel only inside `payload_enc`; nothing here is ever persisted in clear or audited.
 */
const uuid = z.uuid();
/** control characters, `$` and `~` (a function, not a regex: biome forbids control characters in regex literals) */
const bad = (p: string) => [...p].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || c === "$" || c === "~");
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
/** Absolute path in the agent's canonical grammar: no `$`, `~`, control chars, `//`, `.`/`..` segments, trailing `/`; ≤ 1024 (the agent re-checks, D-2 `canon`). */
export const absPath = z.string().min(2).max(1024).refine((p) => p.startsWith("/") && !p.endsWith("/") && !p.includes("//") && !bad(p)
    && !p.split("/").slice(1).some((s) => s === "." || s === ".."), "path");
const relPath = z.string().min(1).max(1024).refine((p) => !p.startsWith("/") && !p.endsWith("/") && !p.includes("//") && !bad(p)
    && !p.split("/").some((s) => s === "." || s === ".."), "relative path");
const volumeName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/);
const project = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const service = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const index = z.number().int().min(0).max(1999);

export const RestoreHeader = z.strictObject({
    v: z.literal(1),
    restore_id: uuid, plan_id: uuid, plan_hash: hex64, stack_id: uuid, rp_id: uuid,
    purpose: z.enum(RESTORE_TASK_PURPOSES),
    mode: z.enum(["new_stack", "selective"]),
    host_role: z.enum(["production", "test"]),
    approvals: z.array(z.enum(["production_target", "destructive_replace"])).max(2),
    workspace: absPath,
    project,
});
export type RestoreHeader = z.infer<typeof RestoreHeader>;

export const ProbePayload = z.strictObject({v: z.literal(1), workspace: absPath.optional()});

export const StagePayload = RestoreHeader.extend({
    manifest: z.strictObject({json_b64: z.string().min(4).max(2_800_000), sig_b64: z.string().min(4).max(2048), sha256: hex64, min_sequence: z.number().int().min(0).optional()}),
    artifacts: z.array(z.strictObject({index, source: z.literal("archive"), url: z.url().max(4096)})).max(200),
    paths: z.array(z.strictObject({index, dest: absPath})).max(200),
});

export const ApplyPayload = RestoreHeader.extend({
    /** Hash of the manifest verified at `restore_stage`: the agent re-reads its staged copy and refuses a different one (`manifest_mismatch`). */
    manifest_sha256: hex64,
    volumes: z.array(z.strictObject({index, name: volumeName, compose_volume: volumeName})).max(100),
    sqlite: z.array(z.strictObject({index, volume: volumeName, relative_path: relPath})).max(100),
    networks: z.array(z.strictObject({name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)})).max(50),
    unpack: z.array(z.strictObject({index, service})).max(100),
});

/**
 * W-TR (ADR-007 A16): engine integrity checks over staged artifacts of a TEST plan. `index` = artifact index into the manifest.
 * D6 (#164): optional `volumes` = manifest indexes of staged VOLUME archives the agent scans for SQLite files. Optional, not defaulted: the builder omits the key unless a scan is requested,
 * so every existing payload stays byte-identical and an agent without the feature never sees an unknown key. At least one of `checks` / `volumes` is non-empty; all indexes are distinct.
 */
export const VerifyPayload = RestoreHeader.extend({
    manifest_sha256: hex64,
    checks: z.array(z.strictObject({index, engine: z.enum(["sqlite", "postgresql"])})).max(100),
    volumes: z.array(index).max(100).optional(),
}).superRefine((p, ctx) => {
    const vols = p.volumes ?? [];
    // duplicate CHECK indexes stay schema-valid (cross-language vector `verify_duplicate_index`: only the agent refuses them, at run time); volume indexes are new, so they are strict
    const overlap = vols.some((v) => p.checks.some((c) => c.index === v));
    if (p.checks.length + vols.length < 1 || p.checks.length + vols.length > 100 || new Set(vols).size !== vols.length || overlap) ctx.addIssue({code: "custom", message: "checks/volumes"});
});

export const CleanupPayload = RestoreHeader.extend({workspace_remove: z.boolean(), volumes: z.boolean(), networks: z.boolean(), containers: z.boolean()});

// --- W17-ii compose types (ADR-007 A14) ---
export const envKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
    .refine((k) => !/^(COMPOSE_|DOCKER_|BUILDKIT_)/.test(k) && !["PATH", "HOME", "HOSTNAME"].includes(k), "reserved");
export const envVal = z.string().max(4096).refine((v) => !/[\0\r\n]/.test(v), "control");
/** Compose reference of a restore workspace: the agent derives the compose files itself (E2); `env` + `override_yml` are secret-bearing (payload_enc only). */
export const ComposeRef = z.strictObject({
    dir: absPath, override_yml: z.string().max(64 * 1024).nullable(),
    env: z.record(envKey, envVal).refine((r) => Object.keys(r).length <= 200, "too many"),
    path_map: z.array(z.strictObject({from: absPath, to: absPath})).max(200),
});
export type ComposeRef = z.infer<typeof ComposeRef>;
export const RenderPayload = RestoreHeader.extend({manifest_sha256: hex64, compose: ComposeRef});
export const DbPayload = RestoreHeader.extend({
    manifest_sha256: hex64, compose: ComposeRef, compose_sha256: hex64, approval: z.unknown().nullable(),
    dbs: z.array(z.strictObject({index, service})).min(1).max(20),
});
export const UpPayload = RestoreHeader.extend({
    manifest_sha256: hex64, compose: ComposeRef, compose_sha256: hex64, approval: z.unknown().nullable(), volumes: z.array(volumeName).max(100),
});

/**
 * #149 (D8): `restore_settle_probe` = the standard restore header + a strict body (the agent's Rust mirror is `deny_unknown_fields`). Read-only on the agent: it waits, lists and inspects.
 * `settle_seconds` defaults to 30 on the agent; `expected_services` = at most 64 DISTINCT names.
 */
export const SETTLE_MAX_SECONDS = 120;
export const SETTLE_MAX_NAMES = 64;
const settleName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
const distinct = (a: readonly string[]) => new Set(a).size === a.length;
export const SettleProbePayload = RestoreHeader.extend({
    settle_seconds: z.number().int().min(0).max(SETTLE_MAX_SECONDS).optional(),
    expected_services: z.array(settleName).max(SETTLE_MAX_NAMES).refine(distinct, "duplicate service").optional(),
});
/** The agent's result of a SUCCEEDED probe: a closed shape (no id, name, image, label, env, mount, command or log). Every key is required. */
const smallInt = (max: number) => z.number().int().min(0).max(max);
export const SettleProbeResult = z.strictObject({
    project,
    settle_seconds: smallInt(SETTLE_MAX_SECONDS),
    services: z.array(z.strictObject({
        service: settleName, replica: smallInt(999),
        state: z.enum(["running", "restarting", "paused", "created", "exited", "dead", "removing"]),
        health: z.enum(["none", "starting", "healthy", "unhealthy"]),
        restart_count: smallInt(1_000_000), exit_code: z.number().int().nullable(),
    })).max(SETTLE_MAX_NAMES),
    missing: z.array(settleName).max(SETTLE_MAX_NAMES).refine(distinct, "duplicate service"),
    ignored: smallInt(1_000_000), truncated: z.boolean(), all_up: z.boolean(),
});
export type SettleProbeResult = z.infer<typeof SettleProbeResult>;

// Pure helpers over the result (no Date / env / DB / crypto); they live here, next to the schema, because `restore-run/` is a pinned file list and `derive.ts` a pinned import list.
/** #149: the validated result of a SUCCEEDED `restore_settle_probe` (closed shape), or `null` when it is malformed. */
export const settleProbeOf = (result: unknown): SettleProbeResult | null => {
    const r = SettleProbeResult.safeParse(result);
    return r.success ? r.data : null;
};

/**
 * #149: does this probe result confirm that every container was up? The agent's own `all_up` is never trusted alone: the dashboard repeats the rule. True only when the result is well formed,
 * names THIS restore's project, nothing is missing / ignored / truncated, at least one container was seen, every container is `running` with health `none` or `healthy`, and every service the
 * render expected (when the caller knows them) is among them. NEVER evidence about the restored data.
 */
export function settleAllUp(result: unknown, project: string, expected: readonly string[] | null): boolean {
    const r = settleProbeOf(result);
    if (!r || !r.all_up || r.project !== project || r.missing.length > 0 || r.ignored > 0 || r.truncated || r.services.length === 0) return false;
    if (!r.services.every((s) => s.state === "running" && (s.health === "none" || s.health === "healthy"))) return false;
    if (expected && expected.length > 0 && expected.length <= SETTLE_MAX_NAMES) {
        const seen = new Set(r.services.map((s) => s.service));
        if (!expected.every((n) => seen.has(n))) return false;
    }
    return true;
}

/**
 * #141 (D10): `restore_host_facts`. NO restore header (the facts are read before a plan exists). The image reference grammar is the agent's `is_image_ref` byte for byte:
 * 1..=512 bytes of `[A-Za-z0-9._/:@-]`, the first alphanumeric, no `..`, no `//` (a reference becomes a Docker API path segment). One bad reference fails the whole task on
 * the agent, so the dashboard filters references with this grammar and never asks for the others (their platforms stay unknown).
 */
export const HOST_FACTS_MAX_IMAGES = 64;
const IMAGE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,511}$/;
export const isImageRef = (s: string): boolean => IMAGE_REF_RE.test(s) && !s.includes("..") && !s.includes("//");
const imageRef = z.string().refine(isImageRef, "image reference");
export const HostFactsPayload = z.strictObject({v: z.literal(1), images: z.array(imageRef).max(HOST_FACTS_MAX_IMAGES).refine(distinct, "duplicate image")});
/** The Docker architecture names the agent may report for a LOCAL image (`host_facts.rs` ARCHES); `arch` itself is only one of the two release targets. */
export const IMAGE_ARCHES = ["amd64", "arm64", "arm", "386", "ppc64le", "s390x", "riscv64"] as const;
/** The agent's result of a SUCCEEDED host-facts task: closed shape, every key always present. `platforms` is non-null exactly when `present`; `free_disk_bytes` is null exactly when a reason is given. */
export const HostFactsResult = z.strictObject({
    arch: z.enum(["amd64", "arm64"]).nullable(),
    free_disk_bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
    free_disk_reason: z.literal("statvfs_failed").nullable(),
    images: z.array(z.strictObject({
        ref: imageRef,
        state: z.enum(["present", "absent", "platform_unknown", "docker_unavailable"]),
        platforms: z.array(z.enum(IMAGE_ARCHES)).min(1).max(IMAGE_ARCHES.length).refine(distinct, "duplicate platform").nullable(),
    }).refine((i) => (i.state === "present") === (i.platforms !== null), "platforms only when present")).max(HOST_FACTS_MAX_IMAGES).refine((a) => distinct(a.map((i) => i.ref)), "duplicate image"),
}).refine((r) => (r.free_disk_bytes === null) === (r.free_disk_reason !== null), "free_disk_reason only when free_disk_bytes is null");
export type HostFactsResult = z.infer<typeof HostFactsResult>;
