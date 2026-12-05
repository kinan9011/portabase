import {z} from "zod";
import type {RestorePlanV1} from "@/fork/restore/schema";
import {engineCheckCount, volumeScanCount} from "@/fork/restore-tasks/build";
import type {RestoreStep} from "./vocab";

/**
 * Pure derivation + per-step result checks of the W18a orchestrator (no Date / env / DB / crypto). The agent is authoritative for every check
 * here; the dashboard repeats them as defence in depth and to give the operator an exact reason.
 */
export type Check = {ok: true} | {ok: false; code: string};
const OK: Check = {ok: true};
const bad = (code: string): Check => ({ok: false, code});

const live = (plan: RestorePlanV1) => plan.actions.filter((a) => a.op !== "skip");
export const needsCompose = (plan: RestorePlanV1): boolean => live(plan).some((a) => a.kind === "compose_up");
export const needsDb = (plan: RestorePlanV1): boolean => live(plan).some((a) => a.kind === "restore_db_dump" && a.destination.kind === "db_service" && a.source.dbms === "postgresql");

/**
 * verify_manifest → probe → stage → apply → [render → (restore_db) → compose_up → check_services → (settle_probe)].
 * #149: `settle_probe` exists only when the CALLER (the run-start service) saw the agent report its capability; it is decided once, here, so the run never changes shape.
 * D29 / W17b (quiesce / guard) add their steps HERE with their own handlers. W-TR appends `integrity` for test restores; its verified wipe is a separate post-terminal phase.
 */
export function deriveSteps(plan: RestorePlanV1, o: {settleProbe?: boolean} = {}): RestoreStep[] {
    const steps: RestoreStep[] = ["verify_manifest", "probe", "stage", "apply"];
    if (needsCompose(plan)) {
        steps.push("render");
        if (needsDb(plan)) steps.push("restore_db");
        steps.push("compose_up", "check_services");
        if (o.settleProbe === true) steps.push("settle_probe");
    }
    // W-TR: a data-only test restore ends with the engine integrity check (only when at least one artifact has a checker). D6 (#164): a staged volume archive counts too: the
    // step then runs the volume scan where the agent can, and records "not available" where it cannot (the step itself is fixed at run creation).
    if (plan.purpose === "test_restore" && (engineCheckCount(plan).checkable > 0 || volumeScanCount(plan) > 0)) steps.push("integrity");
    return steps;
}

const nn = z.number().int().min(0).max(1_000_000);
export const VOLUME_SKIP_REASONS = ["too_many_files", "file_too_large", "archive_budget"] as const;
export type VolumeSkipReason = (typeof VOLUME_SKIP_REASONS)[number];
/** One `volume_scan[]` entry of the agent (#164). Statuses are consistent with their counts: the dashboard repeats what the agent derives and refuses anything else. */
const VolumeScan = z.object({
    index: z.number().int().min(0).max(1999),
    status: z.enum(["ok", "no_sqlite", "skipped"]),
    sqlite_files: nn, checked: nn, skipped_count: nn,
    skipped: z.array(z.object({path: z.string().max(1024), reason: z.enum(VOLUME_SKIP_REASONS)})).max(32),
    symlinks_ignored: nn,
    note: z.literal("no_sqlite_found").optional(),
}).refine((v) => v.sqlite_files === v.checked + v.skipped_count && v.skipped.length <= v.skipped_count
    && (v.status === "ok" ? v.checked > 0 : v.status === "no_sqlite" ? v.sqlite_files === 0 : v.checked === 0 && v.sqlite_files > 0), "volume_scan");
export type VolumeScanEntry = z.infer<typeof VolumeScan>;
const Verify = z.object({
    checks: z.array(z.object({index: z.number(), engine: z.enum(["sqlite", "postgresql"]), status: z.literal("ok")})).max(100),
    volume_scan: z.array(VolumeScan).max(100).optional(),
});
/**
 * W-TR: the `restore_verify` result must report exactly `expected` checks, all `ok`. Anything else is `integrity_failed`.
 * D6: `volumes` = how many volume archives were asked for (0 = none: `volume_scan` must then be absent). Otherwise exactly that many distinct entries.
 */
export function checkVerify(result: unknown, expected: number, volumes = 0): Check {
    const r = Verify.safeParse(result);
    if (!r.success || r.data.checks.length !== expected) return bad("integrity_failed");
    const scan = r.data.volume_scan;
    if (volumes === 0) return scan === undefined ? OK : bad("integrity_failed");
    return scan !== undefined && scan.length === volumes && new Set(scan.map((v) => v.index)).size === volumes ? OK : bad("integrity_failed");
}
/** The validated `volume_scan` of a result that `checkVerify` accepted (`null` when there is none). */
export const volumeScanOf = (result: unknown): VolumeScanEntry[] | null => {
    const r = Verify.safeParse(result);
    return r.success && r.data.volume_scan ? r.data.volume_scan : null;
};

/** A path the AGENT reported (untrusted): at most 100 characters, control and format characters (incl. bidi overrides) replaced. Display text only. */
export const MAX_SHOWN_PATH = 100;
export const safePath = (p: string): string => [...p].slice(0, MAX_SHOWN_PATH).map((c) => (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(c) ? "?" : c)).join("");

/** `integrity_failed` with detail `sqlite_volume`: which SQLite file of a volume archive failed (path only; the agent never returns engine output). */
export function volumeFailureOf(result: unknown): {path: string} | null {
    const r = z.object({detail: z.literal("sqlite_volume"), path: z.string().min(1).max(4096)}).safeParse(result);
    return r.success ? {path: safePath(r.data.path)} : null;
}

// --- stored summary (`fork_restore_run.integrity`, jsonb, CHECK octet_length ≤ 1024) and its view ---
const STORED_MAX_BYTES = 1000;
const MAX_STORED_SKIPS = 5;
export type StoredIntegrity = {
    checked: number; failed: number; not_supported: number;
    volumes?: {archives: number; files_ok: number; no_sqlite: number; skipped_count: number; skipped: {path: string; reason: VolumeSkipReason}[]};
    volumes_unavailable?: number;
    volume_failure?: {path: string};
};
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");

/** Counts of a finished check (+ aggregated volume scans, or the number of volume archives that could not be scanned). Listed skips are dropped until it fits the column. */
export function summarizeIntegrity(c: {checked: number; notSupported: number}, scans: readonly VolumeScanEntry[] | null, volumesUnavailable: number): StoredIntegrity {
    const out: StoredIntegrity = {checked: c.checked, failed: 0, not_supported: c.notSupported};
    if (scans && scans.length > 0) {
        const skipped = scans.flatMap((s) => s.skipped.map((k) => ({path: safePath(k.path), reason: k.reason}))).slice(0, MAX_STORED_SKIPS);
        out.volumes = {archives: scans.length, files_ok: scans.reduce((n, s) => n + s.checked, 0), no_sqlite: scans.filter((s) => s.status === "no_sqlite").length,
            skipped_count: scans.reduce((n, s) => n + s.skipped_count, 0), skipped};
        while (bytes(out) > STORED_MAX_BYTES && out.volumes.skipped.length > 0) out.volumes.skipped.pop();
    }
    if (volumesUnavailable > 0) out.volumes_unavailable = volumesUnavailable;
    return out;
}
export const failedIntegrity = (notSupported: number, f: {path: string}): StoredIntegrity => ({checked: 0, failed: 1, not_supported: notSupported, volume_failure: f});

const StoredSkip = z.object({path: z.string().max(1024), reason: z.enum(VOLUME_SKIP_REASONS)});
const Stored = z.object({
    checked: nn, failed: nn, not_supported: nn,
    volumes: z.object({archives: nn, files_ok: nn, no_sqlite: nn, skipped_count: nn, skipped: z.array(StoredSkip).max(MAX_STORED_SKIPS)}).optional(),
    volumes_unavailable: nn.optional(),
    volume_failure: z.object({path: z.string().max(1024)}).optional(),
});
export const IntegrityView = z.strictObject({
    checked: z.number(), failed: z.number(), notSupported: z.number(),
    volumes: z.strictObject({archives: z.number(), filesOk: z.number(), noSqlite: z.number(), skippedCount: z.number(), skipped: z.array(z.strictObject({path: z.string(), reason: z.enum(VOLUME_SKIP_REASONS)})).max(MAX_STORED_SKIPS)}).optional(),
    volumesUnavailable: z.number().optional(),
    volumeFailure: z.strictObject({path: z.string()}).optional(),
});
export type IntegrityView = z.infer<typeof IntegrityView>;
/** jsonb → view (re-sanitised: a stored value is never trusted for display). Anything that is not a finished summary (e.g. the in-flight request marker) is `null`. */
export function integrityViewOf(v: unknown): IntegrityView | null {
    const r = Stored.safeParse(v);
    if (!r.success) return null;
    const d = r.data;
    return {checked: d.checked, failed: d.failed, notSupported: d.not_supported,
        ...(d.volumes ? {volumes: {archives: d.volumes.archives, filesOk: d.volumes.files_ok, noSqlite: d.volumes.no_sqlite, skippedCount: d.volumes.skipped_count, skipped: d.volumes.skipped.map((k) => ({path: safePath(k.path), reason: k.reason}))}} : {}),
        ...(d.volumes_unavailable ? {volumesUnavailable: d.volumes_unavailable} : {}),
        ...(d.volume_failure ? {volumeFailure: {path: safePath(d.volume_failure.path)}} : {})};
}

/** Σ distinct-artifact `expect.plaintext_size` (nulls ignored). */
export function neededBytes(plan: RestorePlanV1): number {
    const seen = new Set<string>();
    let total = 0;
    for (const a of live(plan)) {
        const id = a.artifact_ids[0];
        if (id === undefined || seen.has(id)) continue;
        seen.add(id);
        total += a.expect.plaintext_size ?? 0;
    }
    return total;
}

const Probe = z.object({
    roots: z.array(z.object({path: z.string(), shared: z.boolean(), free_bytes: z.number().nullable()})).max(64),
    workspace_state: z.enum(["absent", "owned", "foreign"]).nullable(),
    compose_version: z.string().nullable(),
    rules_sha256: z.string().nullable(),
});

export function checkProbe(result: unknown, plan: RestorePlanV1, rulesSha256: string): Check {
    const p = Probe.safeParse(result);
    if (!p.success) return bad("probe_invalid");
    const root = plan.target.restore_root;
    if (!root) return bad("root_missing");
    const r = p.data.roots.find((x) => root === x.path || root.startsWith(`${x.path.replace(/\/+$/, "")}/`));
    if (!r) return bad("root_missing");
    if (!r.shared) return bad("root_not_shared");
    if (r.free_bytes !== null && r.free_bytes < neededBytes(plan)) return bad("insufficient_disk");
    if (p.data.workspace_state === "foreign") return bad("workspace_not_owned");
    if (needsCompose(plan)) {
        if (p.data.compose_version === null) return bad("compose_unavailable");
        if (p.data.rules_sha256 !== rulesSha256) return bad("rules_mismatch");
    }
    return OK;
}

export function checkStage(result: unknown, plan: RestorePlanV1): Check {
    const r = result as {manifest_sequence?: unknown} | null;
    return r && typeof r === "object" && r.manifest_sequence === plan.rp.sequence ? OK : bad("stage_mismatch");
}

const Db = z.object({dbs: z.array(z.object({status: z.string()})).max(500)});
export function checkDb(result: unknown): Check {
    const r = Db.safeParse(result);
    return r.success && r.data.dbs.every((d) => d.status === "restored" || d.status === "reused") ? OK : bad("db_restore_failed");
}

export const ServiceState = z.strictObject({service: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/), state: z.enum(["running", "exited"])});
export type ServiceState = z.infer<typeof ServiceState>;
const Up = z.object({services: z.array(ServiceState).max(500)});
/** `compose_up` result → validated service list (names + running/exited only), or `null` when malformed. */
export function parseServices(result: unknown): ServiceState[] | null {
    const r = Up.safeParse(result);
    return r.success ? r.data.services : null;
}

/** Service names of the render's policy view (`services` map keys). Anything unparsable yields `null`. */
export function expectedServices(policyViewText: string): string[] | null {
    try {
        const doc = JSON.parse(policyViewText) as {services?: unknown};
        if (!doc || typeof doc !== "object" || !doc.services || typeof doc.services !== "object" || Array.isArray(doc.services)) return null;
        return Object.keys(doc.services);
    } catch { return null; }
}

/** Every service of the render must be reported `running`; one exited or missing service ⇒ `service_not_running` (terminal `incomplete`, never success). */
export function checkServices(policyViewText: string, services: readonly ServiceState[]): Check {
    const want = expectedServices(policyViewText);
    if (!want || want.length === 0) return bad("service_not_running");
    const got = new Map(services.map((s) => [s.service, s.state]));
    return want.every((s) => got.get(s) === "running") ? OK : bad("service_not_running");
}
