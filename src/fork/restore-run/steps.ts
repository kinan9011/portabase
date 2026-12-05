import {and, desc, eq} from "drizzle-orm";
import type {ForkPrincipal} from "@/fork/acl";
import {expireQueuedTask} from "@/fork/agent-channel/tasks";
import {TEST_RESTORE_CAPABILITY, VOLUME_SCAN_CAPABILITY} from "@/fork/agent-channel/vocab";
import {forkAgentEnrollment, forkAgentTask} from "@/fork/db/schema/agent-channel";
import {forkRecoveryPoint} from "@/fork/db/schema/recovery";
import {forkRestoreOverride} from "@/fork/db/schema/restore-override";
import {forkRestoreRun, forkRestoreRunTask} from "@/fork/db/schema/restore-run";
import type {ForkDb} from "@/fork/db/handle";
import {enqueueForkNotification} from "@/fork/notify";
import {checkPolicyApproval} from "@/fork/policy/approval";
import {RULES_SHA256} from "@/fork/policy/rules";
import {done, fail, wait, type Handlers, type StepOutcome} from "@/fork/runs/engine";
import {engineCheckCount, volumeScanCount, workspaceOf} from "@/fork/restore-tasks/build";
import {enqueueRestoreTask, resolveManifest, type RestoreTaskDeps} from "@/fork/restore-tasks/enqueue";
import {SETTLE_MAX_NAMES, settleAllUp} from "@/fork/restore-tasks/payload-schema";
import {latestRender, renderVerdict} from "@/fork/restore-tasks/render";
import type {PlanRow} from "@/fork/restore/service";
import type {RestorePlanV1} from "@/fork/restore/schema";
import {checkDb, checkProbe, checkServices, checkStage, checkVerify, expectedServices, failedIntegrity, integrityViewOf, parseServices, summarizeIntegrity, volumeFailureOf, volumeScanOf, type Check} from "./derive";
import type {RestoreRunDeps} from "./deps";
import {defaultManifestFetch, type ManifestBundle} from "./manifest";
import {MAX_EXPIRED_REENQUEUES, REASON_RE, SETTLE_SECONDS, STEP_TASK_TYPE, TRANSIENT_REFUSALS, type JournalStep, type RestoreStep} from "./vocab";

/**
 * Step handlers of the W18a orchestrator on the W12 engine. A handler is IDEMPOTENT: it derives "what to do" from the step journal
 * (`fork_restore_run_task`, written inside the enqueue transaction) and the task row, never from memory. One agent task per step at a time:
 * a task is enqueued only after the previous step finished (the agent runs one task at a time and tasks carry no dependency on each other).
 */
export type RunRow = typeof forkRestoreRun.$inferSelect;
export type RunCtx = {
    d: RestoreRunDeps; run: RunRow; plan: RestorePlanV1; planRow: PlanRow; principal: ForkPrincipal; now: Date;
    /** Per-tick memo of the signed manifest bytes (never persisted, never logged). */
    memo: {manifest?: ManifestBundle | null};
};

export const ACTIVE = ["running", "awaiting_approval"] as const;
export const MANIFEST_FETCH_ATTEMPTS = 30;

export type JournalRow = {
    runId: string; step: string; attempt: number; taskId: string | null; overrideRevision: number | null; createdAt: Date;
    task: {status: string; attempts: number; result: unknown; notAfter: Date} | null;
};

/** Every journal row of one step (newest attempt first) with its task row. */
export async function journalRows(db: ForkDb, runId: string, step: JournalStep): Promise<JournalRow[]> {
    const rows = await db.select({j: forkRestoreRunTask, t: {status: forkAgentTask.status, attempts: forkAgentTask.attempts, result: forkAgentTask.result, notAfter: forkAgentTask.notAfter}})
        .from(forkRestoreRunTask).leftJoin(forkAgentTask, eq(forkAgentTask.id, forkRestoreRunTask.taskId))
        .where(and(eq(forkRestoreRunTask.runId, runId), eq(forkRestoreRunTask.step, step))).orderBy(desc(forkRestoreRunTask.attempt));
    return rows.map((r) => ({runId, step, attempt: r.j.attempt, taskId: r.j.taskId, overrideRevision: r.j.overrideRevision, createdAt: r.j.createdAt, task: r.t && r.t.status ? r.t : null}));
}

/** Task deps for one enqueue: acts as the run's STARTER and writes the journal row in the enqueue transaction. */
export function taskDeps(ctx: Pick<RunCtx, "d" | "principal" | "now"> & {run: {id: string}}, j: {step: JournalStep; attempt: number; overrideRevision?: number | null; afterInsert?: (tx: ForkDb) => Promise<void>}): RestoreTaskDeps {
    const {manifest: _m, principalOf: _p, maxRunMs: _x, owner: _o, ...channel} = ctx.d;
    return {
        ...channel, principal: ctx.principal, now: () => ctx.now,
        onTaskInserted: async (tx, t) => {
            await tx.insert(forkRestoreRunTask).values({runId: ctx.run.id, step: j.step, attempt: j.attempt, taskType: t.type, taskId: t.taskId, overrideRevision: j.overrideRevision ?? null, createdAt: ctx.now});
            if (j.afterInsert) await j.afterInsert(tx); // same transaction as the task row
        },
    };
}

const refusalOutcome = (code: string): StepOutcome => ((TRANSIENT_REFUSALS as readonly string[]).includes(code) ? wait() : fail(REASON_RE.test(code) ? code : "internal_error"));
const agentReason = (result: unknown): string => {
    const r = (result as {reason?: unknown} | null)?.reason;
    return typeof r === "string" && REASON_RE.test(r) ? r : "execution_error";
};

async function manifestOf(ctx: RunCtx): Promise<ManifestBundle | null> {
    if (ctx.memo.manifest !== undefined) return ctx.memo.manifest;
    const [rp] = ctx.run.rpId ? await ctx.d.db.select({manifestRefs: forkRecoveryPoint.manifestRefs}).from(forkRecoveryPoint).where(eq(forkRecoveryPoint.id, ctx.run.rpId)) : [];
    if (!rp) { ctx.memo.manifest = null; return null; }
    const fetch = ctx.d.manifest ?? defaultManifestFetch(ctx.d.db);
    ctx.memo.manifest = await fetch({id: ctx.plan.rp.id, stackId: ctx.plan.rp.stack_id, manifestRefs: rp.manifestRefs});
    return ctx.memo.manifest;
}

type TaskStepOpts = {
    step: Exclude<JournalStep, "cleanup" | "wipe" | "wipe_check">;
    /** Input of the enqueue (the manifest bundle is passed when `manifest: true`). */
    input: (manifest: ManifestBundle | null) => unknown;
    manifest: boolean;
    check?: (result: unknown, last: JournalRow) => Promise<Check | StepOutcome> | Check | StepOutcome;
    /** A succeeded task that is no longer what the run needs (render of an older override revision) is replaced by a new attempt. */
    replaceWhen?: (last: JournalRow) => boolean;
    overrideRevision?: () => Promise<number>;
    /** Runs in the enqueue transaction, right after the journal row (D6: records what the integrity task was asked to do). */
    afterInsert?: (tx: ForkDb) => Promise<void>;
    /** A failed / rejected task: lets a step keep a bounded, sanitised detail of the agent's result before the step fails (D6: the SQLite file that failed). */
    onFailed?: (result: unknown) => Promise<void>;
};

/** D6: was a volume scan asked of this run's integrity task? (the in-flight marker, or an already stored summary that carries scan counts) */
const scanRequested = (integrity: unknown): boolean => (integrity as {volume_scan_requested?: unknown} | null)?.volume_scan_requested === true || integrityViewOf(integrity)?.volumes !== undefined;
/** The target reports the capability that makes `restore_verify` accept `volumes` (next to `test-restore.v1`). An unknown string never matches; nothing here parses a capability. */
async function agentScansVolumes(db: ForkDb, agentId: string): Promise<boolean> {
    const [e] = await db.select({capabilities: forkAgentEnrollment.capabilities}).from(forkAgentEnrollment).where(eq(forkAgentEnrollment.agentId, agentId));
    return !!e && [TEST_RESTORE_CAPABILITY, VOLUME_SCAN_CAPABILITY].every((cap) => e.capabilities.includes(cap));
}

const isOutcome = (x: Check | StepOutcome): x is StepOutcome => "kind" in x;

async function taskStep(ctx: RunCtx, o: TaskStepOpts): Promise<StepOutcome> {
    const rows = await journalRows(ctx.d.db, ctx.run.id, o.step);
    const last = rows[0];
    // an OFFLINE agent never polls, so nothing else would ever expire its never-started task: do it here (the budget below then ends in `agent_offline`)
    if (last?.task?.status === "queued" && last.task.attempts === 0 && last.taskId && last.task.notAfter.getTime() < ctx.now.getTime()
        && (await expireQueuedTask(ctx.d.db, {taskId: last.taskId, agentId: ctx.plan.target.agent_id, now: ctx.now}))) last.task.status = "expired";
    const enqueue = async (): Promise<StepOutcome> => {
        let m: ManifestBundle | null = null;
        if (o.manifest) {
            m = await manifestOf(ctx);
            if (!m) return wait(); // storage unreachable right now: retry next tick (bounded by the run deadline)
        }
        const res = await enqueueRestoreTask(taskDeps(ctx, {step: o.step, attempt: (last?.attempt ?? 0) + 1, overrideRevision: o.overrideRevision ? await o.overrideRevision() : null, afterInsert: o.afterInsert}), o.input(m));
        return res.ok ? wait() : refusalOutcome(res.code);
    };
    if (!last) return enqueue();
    if (!last.task) return fail("internal_error"); // the task row is gone (agent deleted): nothing to wait for
    switch (last.task.status) {
        case "queued": case "leased": case "running": return wait();
        case "succeeded": {
            if (o.replaceWhen?.(last)) return enqueue();
            const c = o.check ? await o.check(last.task.result, last) : ({ok: true} as Check);
            if (isOutcome(c)) return c;
            return c.ok ? done() : fail(c.code);
        }
        case "failed": case "rejected":
            if (o.onFailed) await o.onFailed(last.task.result);
            return fail(agentReason(last.task.result));
        case "expired": {
            // the agent never started it (offline): a fresh task, up to the budget
            const expired = rows.filter((r) => r.task?.status === "expired").length;
            return expired >= MAX_EXPIRED_REENQUEUES ? fail("agent_offline") : enqueue();
        }
        case "cancelled": return fail("task_cancelled");
        default: return fail("internal_error");
    }
}

const contextOf = (plan: RestorePlanV1) => ({stack_id: plan.rp.stack_id, rp_id: plan.rp.id, target_agent_id: plan.target.agent_id});
const hasMemo = (m: ManifestBundle | null): m is ManifestBundle => m !== null;

async function overrideRevision(db: ForkDb, planId: string): Promise<number> {
    const [r] = await db.select({revision: forkRestoreOverride.revision}).from(forkRestoreOverride).where(eq(forkRestoreOverride.planId, planId));
    return r?.revision ?? 0;
}

async function setRunState(ctx: RunCtx, from: "running" | "awaiting_approval", to: "running" | "awaiting_approval", extra: Partial<typeof forkRestoreRun.$inferInsert> = {}): Promise<void> {
    await ctx.d.db.update(forkRestoreRun).set({state: to, updatedAt: ctx.now, ...extra}).where(and(eq(forkRestoreRun.id, ctx.run.id), eq(forkRestoreRun.state, from)));
    ctx.run = {...ctx.run, state: to, ...(extra as Partial<RunRow>)};
}

/** The policy gate of the `render` step (W20a D-6/D-7): fresh verdict of the render the operator is looking at, never a stored one. */
async function renderGate(ctx: RunCtx, last: JournalRow): Promise<StepOutcome> {
    const {d, run, plan} = ctx;
    const row = await latestRender(d.db, {restoreId: run.id, agentId: plan.target.agent_id});
    if (!row || row.taskId !== last.taskId) return fail("render_missing");
    let ws: string;
    try { ws = workspaceOf(plan); } catch { return fail("invalid_input"); }
    const verdict = renderVerdict(row, ws);
    if (verdict.hard.length > 0) return fail("policy_refused");
    const clearToken = async () => {
        if (run.policyApproval === null && run.policyApprovalSha256 === null) return;
        await d.db.update(forkRestoreRun).set({policyApproval: null, policyApprovalSha256: null, policyApprovedBy: null, policyApprovedAt: null, updatedAt: ctx.now}).where(eq(forkRestoreRun.id, run.id));
        ctx.run = {...ctx.run, policyApproval: null, policyApprovalSha256: null, policyApprovedBy: null, policyApprovedAt: null};
    };
    if (verdict.verdict === "allow") {
        await clearToken(); // an "allow" compose takes NO token (enqueue refuses an over-broad one)
        if (run.state === "awaiting_approval") await setRunState(ctx, "awaiting_approval", "running");
        return done();
    }
    if (run.policyApproval !== null) {
        const chk = checkPolicyApproval({verdict, token: run.policyApproval, context: contextOf(plan)});
        if (chk.ok) {
            if (run.state === "awaiting_approval") await setRunState(ctx, "awaiting_approval", "running");
            return done();
        }
        await clearToken(); // stale: the compose, the rules or the context changed since it was approved
    }
    if (run.state === "running") await setRunState(ctx, "running", "awaiting_approval");
    await enqueueForkNotification(d.db, {kind: "restore.needs_approval", dedupeKey: `restore:${run.id}:approval:${row.renderedSha256}`, payload: {stackId: run.stackId}});
    return wait();
}

/**
 * #149: the services the render promised, sent to the probe as `expected_services` (so a service that never came up is reported `missing`). Only when the list is usable
 * (1..64 distinct names that the agent's name rule accepts): otherwise none are sent and none are required, so a odd compose never turns into a refused probe.
 */
export async function settleExpected(d: Pick<RestoreRunDeps, "db">, runId: string, plan: RestorePlanV1): Promise<string[] | null> {
    const row = await latestRender(d.db, {restoreId: runId, agentId: plan.target.agent_id});
    const names = row ? expectedServices(row.policyView) : null;
    return names && names.length > 0 && names.length <= SETTLE_MAX_NAMES && new Set(names).size === names.length && names.every((n) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(n)) ? names : null;
}

/**
 * #149: `verified_by_probe` ONLY when the newest probe task SUCCEEDED and its result confirms every container (`settleAllUp`). Anything else (no step, no task, failed / expired /
 * cancelled task, malformed or unhealthy result) is `started`. Derived from the journal, so a crash between the step finishing and the finalize cannot lose or invent it.
 */
export async function settleVerification(d: Pick<RestoreRunDeps, "db">, run: {id: string}, plan: RestorePlanV1, steps: readonly {name: string; status: string}[]): Promise<"verified_by_probe" | "started"> {
    if (!steps.some((s) => s.name === "settle_probe" && s.status === "done")) return "started";
    const last = (await journalRows(d.db, run.id, "settle_probe"))[0];
    if (!last?.task || last.task.status !== "succeeded") return "started";
    return settleAllUp(last.task.result, plan.target.project, await settleExpected(d, run.id, plan)) ? "verified_by_probe" : "started";
}

export function handlers(ctx: RunCtx): Handlers<RestoreStep, RunCtx> {
    const {run, plan} = ctx;
    const header = {planId: run.planId, planHash: run.planHash, restoreId: run.id};
    const withManifest = (m: ManifestBundle | null) => ({manifest: {json: (m as ManifestBundle).json, sigB64: (m as ManifestBundle).sigB64}});
    return {
        verify_manifest: async (c) => {
            const m = await manifestOf(c);
            if (!hasMemo(m)) {
                const attempts = (c.run.steps as {name: string; attempts: number}[]).find((s) => s.name === "verify_manifest")?.attempts ?? 0;
                return attempts >= MANIFEST_FETCH_ATTEMPTS ? fail("manifest_unavailable") : wait();
            }
            const r = await resolveManifest({...c.d, principal: c.principal}, c.plan, m);
            return "code" in r ? fail(r.code) : done();
        },
        probe: (c) => taskStep(c, {
            step: "probe", manifest: false,
            input: () => ({type: STEP_TASK_TYPE.probe, agentId: plan.target.agent_id, workspace: workspaceOf(plan)}),
            check: (result) => checkProbe(result, c.plan, RULES_SHA256),
        }),
        stage: (c) => taskStep(c, {step: "stage", manifest: true, input: (m) => ({type: STEP_TASK_TYPE.stage, ...header, ...withManifest(m)}), check: (result) => checkStage(result, c.plan)}),
        apply: (c) => taskStep(c, {step: "apply", manifest: true, input: (m) => ({type: STEP_TASK_TYPE.apply, ...header, ...withManifest(m)})}),
        render: async (c) => {
            const rev = await overrideRevision(c.d.db, c.run.planId);
            return taskStep(c, {
                step: "render", manifest: true, overrideRevision: async () => rev,
                input: (m) => ({type: STEP_TASK_TYPE.render, ...header, ...withManifest(m), overrides: undefined}),
                replaceWhen: (last) => (last.overrideRevision ?? 0) !== rev,
                check: (_result, last) => renderGate(c, last),
            });
        },
        restore_db: (c) => taskStep(c, {
            step: "restore_db", manifest: true,
            input: (m) => ({type: STEP_TASK_TYPE.restore_db, ...header, ...withManifest(m), approval: c.run.policyApproval ?? null, overrides: undefined}),
            check: (result) => checkDb(result),
        }),
        compose_up: (c) => taskStep(c, {
            step: "compose_up", manifest: true,
            input: (m) => ({type: STEP_TASK_TYPE.compose_up, ...header, ...withManifest(m), approval: c.run.policyApproval ?? null, overrides: undefined}),
            check: async (result) => {
                const services = parseServices(result);
                if (!services) return fail("execution_error");
                await c.d.db.update(forkRestoreRun).set({services, updatedAt: c.now}).where(eq(forkRestoreRun.id, c.run.id));
                c.run = {...c.run, services};
                return {ok: true};
            },
        }),
        // W-TR (ADR-007 A16): engine integrity check of a data-only test restore; the counts (never output) are kept on the run row.
        // D6 (#164): staged volume archives are scanned for SQLite files when the agent reports VOLUME_SCAN_CAPABILITY. What was asked is decided ONCE, when the task is
        // enqueued, and recorded with the task row; every later tick reads that record, never the (changeable) capabilities.
        integrity: async (c) => {
            const counts = engineCheckCount(c.plan);
            const vols = volumeScanCount(c.plan);
            const rows = await journalRows(c.d.db, c.run.id, "integrity");
            const requested = vols > 0 && (rows.length > 0 ? scanRequested(c.run.integrity) : await agentScansVolumes(c.d.db, c.plan.target.agent_id));
            const unavailable = vols > 0 && !requested ? vols : 0;
            if (rows.length === 0 && counts.checkable === 0 && unavailable > 0) {
                // only volume archives, and this agent cannot scan them: nothing to ask; say so instead of pretending (the signed checksums were checked at stage)
                const integrity = summarizeIntegrity({checked: 0, notSupported: counts.notSupported}, null, unavailable);
                await c.d.db.update(forkRestoreRun).set({integrity, updatedAt: c.now}).where(eq(forkRestoreRun.id, c.run.id));
                c.run = {...c.run, integrity};
                return done();
            }
            return taskStep(c, {
                step: "integrity", manifest: true,
                input: (m) => ({type: STEP_TASK_TYPE.integrity, ...header, ...withManifest(m), ...(requested ? {volumeScan: true} : {})}),
                afterInsert: requested ? async (tx) => { await tx.update(forkRestoreRun).set({integrity: {volume_scan_requested: true}, updatedAt: c.now}).where(eq(forkRestoreRun.id, c.run.id)); } : undefined,
                check: async (result) => {
                    const chk = checkVerify(result, counts.checkable, requested ? vols : 0);
                    if (!chk.ok) return chk;
                    const integrity = summarizeIntegrity({checked: counts.checkable, notSupported: counts.notSupported}, requested ? volumeScanOf(result) : null, unavailable);
                    await c.d.db.update(forkRestoreRun).set({integrity, updatedAt: c.now}).where(eq(forkRestoreRun.id, c.run.id));
                    c.run = {...c.run, integrity};
                    return chk;
                },
                onFailed: async (result) => {
                    const f = volumeFailureOf(result);
                    if (!f) return;
                    const integrity = failedIntegrity(counts.notSupported, f);
                    await c.d.db.update(forkRestoreRun).set({integrity, updatedAt: c.now}).where(eq(forkRestoreRun.id, c.run.id));
                    c.run = {...c.run, integrity};
                },
            });
        },
        // #149 (D8): a READ-ONLY look at the containers after a settle window. It can only upgrade `started`: EVERY way it can go wrong (refused enqueue, agent failure, expiry, cancelled or
        // missing task, malformed result) ends the step `done`; the restore itself already succeeded and the view says the probe could not confirm. Only a transient refusal still waits.
        settle_probe: async (c) => {
            const expected = await settleExpected(c.d, c.run.id, c.plan);
            const out = await taskStep(c, {
                step: "settle_probe", manifest: false,
                input: () => ({type: STEP_TASK_TYPE.settle_probe, ...header, settleSeconds: SETTLE_SECONDS, ...(expected ? {expectedServices: expected} : {})}),
            });
            return out.kind === "fail" ? done() : out;
        },
        check_services: async (c) => {
            const row = await latestRender(c.d.db, {restoreId: c.run.id, agentId: c.plan.target.agent_id});
            if (!row) return fail("render_missing");
            const chk = checkServices(row.policyView, parseServices({services: c.run.services}) ?? []);
            return chk.ok ? done() : fail(chk.code);
        },
    };
}
