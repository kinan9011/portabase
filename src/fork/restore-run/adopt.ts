import {and, eq, inArray} from "drizzle-orm";
import {z} from "zod";
import {actorIn, forkCan, ForkForbiddenError, ForkNotFoundError, type ForkPrincipal} from "@/fork/acl";
import {recordAudit} from "@/fork/audit";
import type {ForkDb} from "@/fork/db/handle";
import {forkArcaneEnvironment} from "@/fork/db/schema/arcane";
import {forkRestoreRun} from "@/fork/db/schema/restore-run";
import {forkStack, forkStackPolicy} from "@/fork/db/schema/stack";
import type {StackInventoryV1} from "@/fork/inventory/schema";
import {SERVICE_NAME} from "@/fork/inventory/labels";
import {withForkLock} from "@/fork/locks";
import {loadStackContext, MATERIALIZE_RATE, type MaterializeDeps} from "@/fork/materialize/apply";
import {planStack} from "@/fork/materialize/plan";
import {SelectionSchema, type Selection} from "@/fork/materialize/types";
import {assertForkConfigAllowed, ForkLockedError} from "@/fork/mode";
import {checkRate} from "@/fork/net/rate-limit";
import {assertForkResource} from "@/fork/resource-scope";
import type {RestorePlanV1} from "@/fork/restore/schema";
import {loadPlanRow} from "@/fork/restore/service";
import type {StepRecord} from "@/fork/runs/engine";
import {ScheduleSchema} from "@/fork/schedule/schedule";
import {activateStackPolicy, type ActivateReason} from "@/fork/stack-policy/activate";
import {knownKeys, validateSelection} from "@/fork/stack-policy/validate-selection";
import {readAgent} from "@/fork/upstream";

/**
 * #148: "Protect this stack again" after a restore onto a new machine. The restored stack is the `fork_stack` row the new machine's environment discovered
 * (same compose project as the plan's target, an environment of the run's target agent). Adopting it = the W11 activation of THAT stack with the old stack's
 * schedule, retention, storage channels and the part of its selection that still means something there. ONE binding path: `activateStackPolicy` → `materializeStack`.
 * Nothing of the old stack is touched (its sources and policy stay). No new column: "protected" is the target stack's active policy; the run → stack link is in the audit.
 * Codes only: every refusal is a closed reason; the UI owns the sentences. No agent string, path or password leaves this module.
 */
export const ADOPT_REASONS = [
    "run_not_succeeded", "purpose_not_eligible", "mode_not_eligible", "no_compose", "plan_invalid", "target_agent_gone",
    "target_stack_not_found", "target_ambiguous", "same_stack", "source_not_protected", "already_protected",
] as const;
export type AdoptReason = (typeof ADOPT_REASONS)[number];
type Code = "forbidden" | "not_found" | "locked" | "rate_limited" | "invalid_input" | "refused";
export type AdoptRefusal = {ok: false; code: Code; reason?: AdoptReason | ActivateReason; services?: string[]; retryAfterSeconds?: number};

/** What could not be carried over to the new machine (bounded; keys are completeness keys of the OLD stack, already validated when they were stored). */
export type NotCarried = {keys: string[]; databases: string[]; manual: number; accepted: number; stop: number};
export type AdoptPreview = {
    targetStackId: string; targetStackName: string; agentName: string; verification: "started" | "verified_by_probe";
    sources: {role: string; name: string}[]; schedule: {preset: string; timezone: string} | null; keepLast: number | null; channels: number;
    notCarried: NotCarried; needsPassword: string[]; dockerConfirmed: boolean;
};
export type AdoptResult = {ok: true; targetStackId: string; created: number; updated: number; unchanged: number; deferred: number; nextRun: string | null} | AdoptRefusal;

const Input = z.strictObject({runId: z.uuid()});
const AdoptInput = z.strictObject({runId: z.uuid(), secrets: z.record(z.string().regex(SERVICE_NAME), z.string().min(1).max(512)).default({})});
const MAX_LIST = 50;
const MAX_SOURCES = 200;
const NAME_MAX = 128;
const bound = (s: string) => (s.length > NAME_MAX ? `${s.slice(0, NAME_MAX - 1)}…` : s);

type Run = typeof forkRestoreRun.$inferSelect;

/** Pure: the run-level preconditions, in a fixed order (first failing one wins). */
export function runIneligibility(run: Pick<Run, "state" | "purpose" | "mode" | "verification" | "targetAgentId">): AdoptReason | null {
    if (run.state !== "succeeded") return "run_not_succeeded";
    if (run.purpose !== "restore") return "purpose_not_eligible";
    if (run.mode !== "new_stack") return "mode_not_eligible";
    // `data_only` (or nothing recorded): no compose project was started, so there is no stack on the new machine to protect. verified_by_probe is NOT required.
    if (run.verification !== "started" && run.verification !== "verified_by_probe") return "no_compose";
    if (!run.targetAgentId) return "target_agent_gone";
    return null;
}

const isActive = (p: {activatedAt: Date | null; deactivatedAt: Date | null} | undefined) => !!p?.activatedAt && !p.deactivatedAt;

type Resolved = {ok: true; plan: RestorePlanV1; targetStackId: string; targetStackName: string; protected: boolean} | {ok: false; reason: AdoptReason};

/** Finds the restored stack on the new machine and checks every precondition except the caller's rights. Read-only. */
export async function resolveAdoption(db: ForkDb, run: Run, plan?: Awaited<ReturnType<typeof loadPlanRow>>): Promise<Resolved> {
    const bad = runIneligibility(run);
    if (bad) return {ok: false, reason: bad};
    const agent = await readAgent(db, run.targetAgentId as string);
    if (!agent || agent.deleted || agent.archived) return {ok: false, reason: "target_agent_gone"};
    const p = plan ?? await loadPlanRow({db}, run.planId, run.planHash);
    if (!p.ok) return {ok: false, reason: "plan_invalid"};
    // environments the plan targeted AND that still belong to the run's target agent (an environment re-mapped since is not the new machine any more)
    const envIds = p.plan.target.environment_ids.length === 0 ? [] : (await db.select({id: forkArcaneEnvironment.id}).from(forkArcaneEnvironment)
        .where(and(inArray(forkArcaneEnvironment.id, p.plan.target.environment_ids), eq(forkArcaneEnvironment.agentId, run.targetAgentId as string)))).map((e) => e.id);
    const stacks = envIds.length === 0 ? [] : await db.select({id: forkStack.id, name: forkStack.displayName}).from(forkStack)
        .where(and(eq(forkStack.organizationId, run.organizationId), eq(forkStack.composeProject, p.plan.target.project), inArray(forkStack.environmentId, envIds))).limit(2);
    if (stacks.length === 0) return {ok: false, reason: "target_stack_not_found"};
    if (stacks.length > 1) return {ok: false, reason: "target_ambiguous"};
    const target = stacks[0];
    if (target.id === run.stackId) return {ok: false, reason: "same_stack"};
    const [src] = await db.select({activatedAt: forkStackPolicy.activatedAt, deactivatedAt: forkStackPolicy.deactivatedAt}).from(forkStackPolicy).where(eq(forkStackPolicy.stackId, run.stackId));
    if (!isActive(src)) return {ok: false, reason: "source_not_protected"};
    const [tgt] = await db.select({activatedAt: forkStackPolicy.activatedAt, deactivatedAt: forkStackPolicy.deactivatedAt}).from(forkStackPolicy).where(eq(forkStackPolicy.stackId, target.id));
    return {ok: true, plan: p.plan, targetStackId: target.id, targetStackName: target.name, protected: isActive(tgt)};
}

/** Read model of the run page: what the panel may offer. `allowed` = the viewer holds `stacks.backup.manage` (system administrator). */
export type AdoptionView = {state: "available" | "protected" | "unavailable"; reason: AdoptReason | null; targetStackId: string | null; allowed: boolean};
export async function adoptionViewOf(db: ForkDb, principal: ForkPrincipal | null | undefined, run: Run, plan: Awaited<ReturnType<typeof loadPlanRow>>): Promise<AdoptionView> {
    const allowed = !!principal && forkCan(actorIn(principal, run.organizationId), "stacks.backup.manage");
    const r = await resolveAdoption(db, run, plan);
    if (!r.ok) return {state: "unavailable", reason: r.reason, targetStackId: null, allowed};
    return r.protected ? {state: "protected", reason: null, targetStackId: r.targetStackId, allowed} : {state: "available", reason: null, targetStackId: r.targetStackId, allowed};
}

// ---- carry-over (pure) ----------------------------------------------------------------------------------------------------------------

export type SourcePolicy = {selection: unknown; schedule: unknown; policy: unknown; storageChannelIds: string[]; acceptedExclusions: string[]};
export type Carried = {selection: Selection; storageChannelIds: string[]; schedule: unknown; retention: unknown; acceptedExclusions: string[]};

/** Source volume name → the volume this plan restored it into (project rename, `mappings.volumes`). Skipped actions restored nothing. */
export function volumeMapOf(plan: Pick<RestorePlanV1, "actions">): Map<string, string> {
    const m = new Map<string, string>();
    for (const a of plan.actions) {
        if (a.kind !== "restore_volume" || a.op === "skip" || !a.resource_key?.startsWith("volume:") || a.destination.kind !== "volume" || !a.destination.name) continue;
        m.set(a.resource_key.slice("volume:".length), a.destination.name);
    }
    return m;
}

/**
 * The old stack's policy, translated to the restored stack. Schedule, retention and channels are copied as they are (activation re-validates them).
 * Selection keys are mapped through the plan's volume destinations; whatever still does not exist (or validate) on the new machine is DROPPED and
 * reported, so the planner's defaults apply there (a dropped exclusion means more is backed up, never less in silence). SQLite inputs are always
 * dropped: their file path is a path of the OLD machine and nothing here can tell the new one.
 */
export function carryOver(src: SourcePolicy, plan: Pick<RestorePlanV1, "actions">, inv: StackInventoryV1, roots: readonly string[]): {carried: Carried; notCarried: NotCarried} {
    const parsed = SelectionSchema.safeParse(src.selection);
    const s: Selection = parsed.success ? parsed.data : SelectionSchema.parse({});
    const vmap = volumeMapOf(plan);
    const mapKey = (k: string) => (k.startsWith("volume:") ? `volume:${vmap.get(k.slice("volume:".length)) ?? k.slice("volume:".length)}` : k);
    const droppedKeys: string[] = [];
    const droppedDb: string[] = [];
    let droppedManual = 0;

    const databases: Selection["databases"] = {};
    for (const [svc, db] of Object.entries(s.databases)) {
        if (db.kind === "sqlite") droppedDb.push(svc);
        else databases[svc] = db;
    }
    let sel: Selection = {...s, includeKeys: s.includeKeys.map(mapKey), excludeKeys: s.excludeKeys.map(mapKey), databases};
    // one pass: drop every entry the validator reports, then re-validate (activation refuses `selection_invalid` if anything were left)
    const issues = validateSelection(inv, sel, roots);
    const badKeys = new Set(issues.filter((i) => i.field === "keys" || i.field === "volumes").map((i) => i.key));
    const badManual = new Set(issues.filter((i) => i.field.startsWith("manual:")).map((i) => Number(i.field.slice("manual:".length))));
    const badDb = new Set(issues.filter((i) => i.field.startsWith("databases:")).map((i) => i.field.slice("databases:".length)));
    const keep = (k: string) => { if (badKeys.has(k)) { droppedKeys.push(k); return false; } return true; };
    sel = {
        ...sel,
        includeKeys: sel.includeKeys.filter(keep), excludeKeys: sel.excludeKeys.filter(keep),
        manual: sel.manual.filter((_, i) => { if (badManual.has(i)) { droppedManual++; return false; } return true; }),
        databases: Object.fromEntries(Object.entries(sel.databases).filter(([svc]) => { if (badDb.has(svc)) { droppedDb.push(svc); return false; } return true; })),
    };
    const services = new Set(inv.services.map((x) => x.name));
    const stop = sel.stop.filter((x) => services.has(x));
    const known = knownKeys(inv);
    const accepted = src.acceptedExclusions.map(mapKey).filter((k) => known.has(k));
    return {
        carried: {selection: {...sel, stop}, storageChannelIds: [...src.storageChannelIds], schedule: src.schedule, retention: src.policy, acceptedExclusions: accepted},
        notCarried: {keys: droppedKeys.slice(0, MAX_LIST), databases: [...new Set(droppedDb)].sort().slice(0, MAX_LIST), manual: droppedManual, accepted: src.acceptedExclusions.length - accepted.length, stop: sel.stop.length - stop.length},
    };
}

/** The agent ran `docker compose up` on the new machine in this very run: that is the Docker-access evidence the materializer otherwise asks the operator for (one canary only). */
export const composeUpDone = (run: Pick<Run, "steps">) => (run.steps as StepRecord[]).some((s) => s.name === "compose_up" && s.status === "done");

// ---- services ---------------------------------------------------------------------------------------------------------------------------

type Gate = {ok: true; run: Run} | AdoptRefusal;

/** principal → run row → `stacks.backup.manage` on the run's organization, which must also own the run's (old) stack (identical not_found for foreign/missing, SEC-12). Denials are audited. */
async function authorize(d: MaterializeDeps, runId: string, action: string): Promise<Gate> {
    const p = d.principal;
    const denied = (organizationId: string | null, details: Record<string, unknown>) =>
        recordAudit(d.db, {organizationId, actorUserId: p?.userId ?? null, action, resourceType: "restore_run", resourceId: runId, result: "denied", details, now: d.now?.()});
    if (!p) return {ok: false, code: "forbidden"};
    const [run] = await d.db.select().from(forkRestoreRun).where(eq(forkRestoreRun.id, runId));
    try {
        await assertForkResource(d.db, p, "stacks.backup.manage", {kind: "restore_run", id: runId});
        if (!run) throw new ForkNotFoundError();
        // the old stack's policy is read and copied: it must belong to the run's organization. Then the capability above (checked against that same
        // organization) is the capability on the old stack too; a second assertForkResource would give the same answer (mutation sweep M17).
        const [src] = await d.db.select({o: forkStack.organizationId}).from(forkStack).where(eq(forkStack.id, run.stackId));
        if (src?.o !== run.organizationId) throw new ForkNotFoundError();
    } catch (e) {
        if (e instanceof ForkNotFoundError) { await denied(null, {reason: "not_found"}); return {ok: false, code: "not_found"}; }
        if (e instanceof ForkForbiddenError) { await denied(run?.organizationId ?? null, {reason: "forbidden"}); return {ok: false, code: "forbidden"}; }
        throw e;
    }
    return {ok: true, run};
}

async function sourcePolicyOf(db: ForkDb, stackId: string): Promise<SourcePolicy | null> {
    const [p] = await db.select().from(forkStackPolicy).where(eq(forkStackPolicy.stackId, stackId));
    return p ? {selection: p.selection, schedule: p.schedule, policy: p.policy, storageChannelIds: p.storageChannelIds, acceptedExclusions: p.acceptedExclusions} : null;
}

/** Read-only: what adopting would bind (the dialog shows it before anything is written). */
export async function previewAdoption(d: MaterializeDeps, raw: unknown): Promise<{ok: true; preview: AdoptPreview} | AdoptRefusal> {
    const input = Input.safeParse(raw);
    if (!input.success) return {ok: false, code: "invalid_input"};
    const g = await authorize(d, input.data.runId, "fork.restore_run.adopt_preview");
    if (!g.ok) return g;
    const run = g.run;
    const r = await resolveAdoption(d.db, run);
    if (!r.ok) return {ok: false, code: "refused", reason: r.reason};
    if (r.protected) return {ok: false, code: "refused", reason: "already_protected"};
    const ctx = await loadStackContext(d.db, r.targetStackId);
    if (!ctx?.inventory) return {ok: false, code: "refused", reason: "no_inventory"};
    const src = await sourcePolicyOf(d.db, run.stackId);
    if (!src) return {ok: false, code: "refused", reason: "source_not_protected"};
    const {carried, notCarried} = carryOver(src, r.plan, ctx.inventory, ctx.allowedRoots);
    const planned = planStack(ctx.inventory, carried.selection, ctx.allowedRoots);
    const sched = ScheduleSchema.safeParse(carried.schedule);
    const keepLast = (carried.retention as {keep_last?: unknown} | null)?.keep_last;
    return {ok: true, preview: {
        targetStackId: r.targetStackId, targetStackName: bound(r.targetStackName), agentName: bound(run.targetAgentName), verification: run.verification as AdoptPreview["verification"],
        sources: planned.sources.slice(0, MAX_SOURCES).map((s) => ({role: s.role, name: bound(s.memberName)})),
        schedule: sched.success ? {preset: sched.data.preset, timezone: sched.data.timezone} : null, keepLast: typeof keepLast === "number" ? keepLast : null,
        channels: new Set(carried.storageChannelIds).size, notCarried,
        needsPassword: planned.sources.filter((s) => s.needsSecret && s.secretFor).map((s) => s.secretFor as string).slice(0, MAX_LIST),
        dockerConfirmed: composeUpDone(run),
    }};
}

/**
 * Adopt: gates → preconditions → under a per-target-stack lock, re-check "not protected yet" → `activateStackPolicy` (which re-authorizes on the TARGET stack:
 * system admin, upstream agent ACL D31, encryption D39, channel rule §4.5, selection validation, agent version; materializes in one transaction; audits).
 * A second call (also a concurrent one) is refused `already_protected`; the materializer's unique (stack, resource key) makes duplicate sources impossible anyway.
 */
export async function adoptRestoredStack(d: MaterializeDeps, raw: unknown): Promise<AdoptResult> {
    const input = AdoptInput.safeParse(raw);
    if (!input.success) return {ok: false, code: "invalid_input"};
    const {runId, secrets} = input.data;
    const g = await authorize(d, runId, "fork.restore_run.adopt");
    if (!g.ok) return g;
    const run = g.run;
    const p = d.principal as ForkPrincipal;
    const audit = (result: "success" | "denied" | "failure", details: Record<string, unknown>) =>
        recordAudit(d.db, {organizationId: run.organizationId, actorUserId: p.userId, action: "fork.restore_run.adopt", resourceType: "restore_run", resourceId: runId, result, details, now: d.now?.()});
    const refuse = async (code: Code, reason: AdoptRefusal["reason"], extra: Partial<AdoptRefusal> = {}, details: Record<string, unknown> = {}): Promise<AdoptRefusal> => {
        await audit("denied", {reason: reason ?? code, sourceStackId: run.stackId, ...details});
        return {ok: false, code, ...(reason ? {reason} : {}), ...extra};
    };
    try {
        await (d.assertConfigAllowed ?? assertForkConfigAllowed)();
    } catch (e) {
        if (e instanceof ForkLockedError) return refuse("locked", undefined);
        throw e;
    }
    const rate = (d.rate ?? checkRate)(`${p.userId}:adopt`, MATERIALIZE_RATE.limit, MATERIALIZE_RATE.windowMs, d.now?.().getTime());
    if (!rate.ok) return refuse("rate_limited", undefined, {retryAfterSeconds: rate.retryAfterSeconds});

    const r = await resolveAdoption(d.db, run);
    if (!r.ok) return refuse("refused", r.reason);
    const ids = {sourceStackId: run.stackId, targetStackId: r.targetStackId};
    // "already protected" is decided under the lock only (one check, race-safe)

    return withForkLock(d.db, `adopt:${r.targetStackId}`, async (tx) => {
        // re-check under the lock: a concurrent adopt that won has committed its activation by the time we get here
        const [cur] = await tx.select({activatedAt: forkStackPolicy.activatedAt, deactivatedAt: forkStackPolicy.deactivatedAt}).from(forkStackPolicy).where(eq(forkStackPolicy.stackId, r.targetStackId));
        if (isActive(cur)) return refuse("refused", "already_protected", {}, ids);
        const ctx = await loadStackContext(d.db, r.targetStackId);
        if (!ctx?.inventory) return refuse("refused", "no_inventory", {}, ids);
        const src = await sourcePolicyOf(d.db, run.stackId);
        if (!src) return refuse("refused", "source_not_protected", {}, ids);
        const {carried, notCarried} = carryOver(src, r.plan, ctx.inventory, ctx.allowedRoots);
        const counts = {items: notCarried.keys.length, /* `keys` would be masked by the audit redactor */ databases: notCarried.databases.length, manual: notCarried.manual, accepted: notCarried.accepted, stop: notCarried.stop};
        const a = await activateStackPolicy(d, {stackId: r.targetStackId, selection: carried.selection, storageChannelIds: carried.storageChannelIds, secrets,
            confirmDockerAccess: composeUpDone(run), schedule: carried.schedule, retention: carried.retention, acceptedExclusions: carried.acceptedExclusions});
        if (!a.ok) {
            // the activation's own refusal, as a closed reason; its message and selection issues are not passed on
            return refuse(a.code, a.reason, a.services ? {services: a.services.slice(0, MAX_LIST)} : {}, {...ids, notCarried: counts});
        }
        await audit("success", {...ids, planHash: a.planHash, sourcesCreated: a.created, sourcesUpdated: a.updated, deferred: a.deferred.length, notCarried: counts, verification: run.verification});
        return {ok: true as const, targetStackId: r.targetStackId, created: a.created, updated: a.updated, unchanged: a.unchanged, deferred: a.deferred.length, nextRun: a.nextRuns[0] ?? null};
    });
}
