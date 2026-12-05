/**
 * W18a restore orchestrator vocabulary. PURE (no Date / env / DB / crypto): imported by the schema, the derivation and the read model.
 * Honest terminal states only: nothing here may claim a restore was "tested" (D36 / D-7); `verification` says what was actually observed.
 */
export const RESTORE_RUN_STATES = ["running", "awaiting_approval", "succeeded", "incomplete", "failed", "cancelled"] as const;
export const ACTIVE_RESTORE_RUN_STATES = ["running", "awaiting_approval"] as const;
export const RESTORE_STEPS = ["verify_manifest", "probe", "stage", "apply", "render", "restore_db", "compose_up", "check_services", "integrity", "settle_probe"] as const;
/** Steps that enqueue an agent task (+ the explicit `cleanup` request). Journal rows only exist for these. */
export const JOURNAL_STEPS = ["probe", "stage", "apply", "render", "restore_db", "compose_up", "cleanup", "integrity", "wipe", "wipe_check", "settle_probe"] as const;
export const STEP_TASK_TYPE = {
    probe: "restore_probe", stage: "restore_stage", apply: "restore_apply", render: "compose_render", restore_db: "restore_db", compose_up: "compose_up", cleanup: "restore_cleanup",
    // W-TR (ADR-007 A16): engine integrity check of a test restore, and the verified wipe (post-terminal phase owned by `src/fork/test-restore/wipe.ts`)
    integrity: "restore_verify", wipe: "restore_cleanup", wipe_check: "restore_probe",
    // #149 (D8): read-only container check after `check_services`; only exists for runs started on an agent that reports `restore.settle-probe.v1`
    settle_probe: "restore_settle_probe",
} as const;
/** #149: seconds the agent waits after `compose up` before it looks at the containers (agent default too; the agent caps it at 120). */
export const SETTLE_SECONDS = 30;
/** What the run observed: `started` = every rendered service reported running right after `compose up`; `data_only` = a plan without compose;
 * W-TR: `data_verified` = a test restore whose data was read back and engine-checked (never "the app started").
 * #149: `verified_by_probe` = the post-start probe found every container running (and healthy where it has a healthcheck) after the settle window. It says nothing about the restored DATA. */
export const VERIFICATIONS = ["started", "data_only", "data_verified", "verified_by_probe"] as const;
export const ORCH_REASONS = ["manifest_unavailable", "reauth_failed", "agent_offline", "root_missing", "root_not_shared", "insufficient_disk",
    "compose_unavailable", "rules_mismatch", "workspace_not_owned", "probe_invalid", "stage_mismatch", "db_restore_failed", "service_not_running",
    "task_cancelled", "execution_error", "run_timeout", "cancelled", "internal_error", "integrity_failed", "engine_unavailable"] as const;
/** Enqueue refusals that only mean "not now": the step waits (bounded by the run deadline). Every other refusal is permanent. */
export const TRANSIENT_REFUSALS = ["rate_limited", "locked", "signing_unavailable", "artifact_unavailable"] as const;
export const MAX_EXPIRED_REENQUEUES = 3;
export const REASON_RE = /^[a-z_]{1,64}$/;
export const restoreConfirmPhrase = (project: string) => `RESTORE ${project}`;

export type RestoreRunState = (typeof RESTORE_RUN_STATES)[number];
export type RestoreStep = (typeof RESTORE_STEPS)[number];
export type JournalStep = (typeof JOURNAL_STEPS)[number];
export type Verification = (typeof VERIFICATIONS)[number];
