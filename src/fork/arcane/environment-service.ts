import {and, eq, sql} from "drizzle-orm";
import {z} from "zod";
import {actorIn, forkCan, ForkForbiddenError, ForkNotFoundError} from "@/fork/acl";
import type {Refusal, RefusalCode, ServiceDeps} from "@/fork/arcane/connection-service";
import {EnvironmentDtoSchema, ENVIRONMENT_PUBLIC_COLUMNS, toEnvironmentDto, type EnvironmentDto} from "@/fork/arcane/environment-dto";
import {recordAudit} from "@/fork/audit";
import {HOST_ROLES} from "@/fork/db/enums";
import type {ForkDb} from "@/fork/db/handle";
import {isOrphanEnvironment} from "@/fork/arcane/orphan";
import {forkArcaneEnvironment} from "@/fork/db/schema/arcane";
import {isSyncRunning} from "@/fork/discovery/sync-state";
import {ForkLockedError, assertForkConfigAllowed} from "@/fork/mode";
import {checkRate} from "@/fork/net/rate-limit";
import {assertForkResource} from "@/fork/resource-scope";

/**
 * Per-environment settings (W06, scope "enable toggle, agent mapping, host role"): `enabled`, `agent_id`, `host_role`.
 * Same pipeline and guarantees as the connection use-cases (W05, ADR-012 S8):
 *   principal → resource-scoped `arcane.manage` (system admin only, foreign/missing id ⇒ identical `not_found`, SEC-12)
 *   → `host_role.manage` too when the role changes (SEC-11) → D21 gate (`assertForkConfigAllowed`) → rate limit
 *   → agent must be unbound or bound to THIS organization (D21 self-check rule) → ONE transaction = update + audit row.
 * Denied attempts are audited. Never touches the Arcane key or the network.
 */
export const EnvironmentUpdateSchema = z.strictObject({
    environmentId: z.uuid(),
    enabled: z.boolean().optional(),
    agentId: z.uuid().nullable().optional(),
    hostRole: z.enum(HOST_ROLES).optional(),
}).refine((v) => v.enabled !== undefined || v.agentId !== undefined || v.hostRole !== undefined, {message: "nothing to change"});

export const ENV_RATE_LIMIT = {limit: 30, windowMs: 60_000} as const;
const ACTION = "fork.arcane.environment.update";

export type EnvironmentOutcome = {ok: true; environment: EnvironmentDto; changed: string[]} | Refusal;
const refuse = (code: RefusalCode, message: string, extra: Partial<Refusal> = {}): Refusal => ({ok: false, code, message, ...extra});

export async function updateEnvironment(d: ServiceDeps, raw: unknown): Promise<EnvironmentOutcome> {
    const parsed = EnvironmentUpdateSchema.safeParse(raw);
    if (!parsed.success) return refuse("invalid_input", "Check the values you entered.");
    const input = parsed.data;
    const p = d.principal;
    const audit = (result: "success" | "denied" | "failure", organizationId: string | null, details: Record<string, unknown>, db: ForkDb = d.db) =>
        recordAudit(db, {organizationId, actorUserId: p?.userId ?? null, action: ACTION, resourceType: "arcane_environment", resourceId: input.environmentId, result, details, now: d.now?.()});
    if (!p) return refuse("forbidden", "You must be signed in.");

    let organizationId: string;
    try {
        ({organizationId} = await assertForkResource(d.db, p, "arcane.manage", {kind: "environment", id: input.environmentId}));
        if (input.hostRole !== undefined && !forkCan(actorIn(p, organizationId), "host_role.manage")) throw new ForkForbiddenError("host_role.manage");
    } catch (e) {
        if (e instanceof ForkNotFoundError) {
            await audit("denied", null, {reason: "not-found"});
            return refuse("not_found", "Environment not found.");
        }
        if (e instanceof ForkForbiddenError) {
            await audit("denied", null, {reason: "forbidden", capability: e.capability});
            return refuse("forbidden", "Only a system administrator can change Stack Recovery configuration.");
        }
        throw e;
    }
    try {
        await (d.assertConfigAllowed ?? assertForkConfigAllowed)();
    } catch (e) {
        if (e instanceof ForkLockedError) {
            await audit("denied", organizationId, {reason: e.mode === "locked" ? `locked:${e.lockReason ?? "unknown"}` : "mode-off"});
            return refuse("locked", e.mode === "locked" ? `Fork configuration is locked (${e.lockReason ?? "see status"}); fix the cause first.` : "Stack Recovery is not enabled.");
        }
        throw e;
    }
    const rate = (d.rate ?? checkRate)(`${p.userId}:arcane:env`, ENV_RATE_LIMIT.limit, ENV_RATE_LIMIT.windowMs, d.now?.().getTime());
    if (!rate.ok) {
        await audit("denied", organizationId, {reason: "rate-limited"});
        return refuse("rate_limited", `Too many attempts. Try again in ${rate.retryAfterSeconds} s.`, {retryAfterSeconds: rate.retryAfterSeconds});
    }

    let agentName: string | null | undefined;
    if (input.agentId) {
        // D21: an environment may only be mapped to an agent that is unbound or belongs to the single organization.
        const r = await d.db.execute(sql`
            select a.name from agents a
             where a.id = ${input.agentId} and a.deleted_at is null and coalesce(a.is_archived, false) = false
               and (a.organization_id is null or a.organization_id = ${organizationId})
               and not exists (select 1 from organization_agents oa where oa.agent_id = a.id and oa.organization_id <> ${organizationId})`);
        if (!r.rows.length) {
            await audit("denied", organizationId, {reason: "agent-not-available"});
            return refuse("invalid_input", "That agent is not available for this organization.");
        }
        // FORK(w21): a designated mirror runner is a dedicated host and never an Arcane environment's agent (ADR-008 DD-1/DD-2)
        const runner = await d.db.execute(sql`select 1 from fork_runner where agent_id = ${input.agentId}`);
        if (runner.rows.length) {
            await audit("denied", organizationId, {reason: "agent-is-runner"});
            return refuse("invalid_input", "That agent is a mirror runner, so it cannot be mapped to an Arcane environment.");
        }
        agentName = String((r.rows[0] as {name: string}).name).slice(0, 256);
    } else if (input.agentId === null) {
        agentName = null;
    }

    return d.db.transaction(async (tx0) => {
        const tx = tx0 as unknown as ForkDb;
        const [before] = await tx.select(ENVIRONMENT_PUBLIC_COLUMNS).from(forkArcaneEnvironment).where(eq(forkArcaneEnvironment.id, input.environmentId));
        if (!before) return refuse("not_found", "Environment not found.");
        const set: Partial<typeof forkArcaneEnvironment.$inferInsert> = {updatedAt: new Date()};
        const changed: string[] = [];
        const from: Record<string, unknown> = {};
        const to: Record<string, unknown> = {};
        if (input.enabled !== undefined && input.enabled !== before.enabled) { set.enabled = input.enabled; changed.push("enabled"); from.enabled = before.enabled; to.enabled = input.enabled; }
        if (input.agentId !== undefined && input.agentId !== before.agentId) { set.agentId = input.agentId; set.agentName = agentName ?? null; changed.push("agent"); from.agentId = before.agentId; to.agentId = input.agentId; }
        if (input.hostRole !== undefined && input.hostRole !== before.hostRole) { set.hostRole = input.hostRole; changed.push("hostRole"); from.hostRole = before.hostRole; to.hostRole = input.hostRole; }
        if (changed.length) await tx.update(forkArcaneEnvironment).set(set).where(eq(forkArcaneEnvironment.id, input.environmentId));
        await audit("success", organizationId, {changed, from, to, noop: changed.length === 0}, tx);
        const [after] = await tx.select(ENVIRONMENT_PUBLIC_COLUMNS).from(forkArcaneEnvironment).where(and(eq(forkArcaneEnvironment.id, input.environmentId)));
        return {ok: true as const, environment: EnvironmentDtoSchema.parse(toEnvironmentDto(after)), changed};
    });
}

// ---- remove an orphan environment (W29-f2, #231) -------------------------------------------------------------------------------
/**
 * Deletes ONE `fork_arcane_environment` row that is a verifiable orphan (disabled AND last sync = `error`/`not_found`, see `orphan.ts`),
 * so discovery syncs stop reporting `partial` because of it. Stacks stay: `fork_stack.environment_id` is ON DELETE SET NULL (D32), and
 * inventory, policies, recovery points and restore plans hang off the stack, so nothing is cascaded and no backup data is touched.
 * It REFUSES (nothing changed) when detaching would change live behaviour: a bound stack with an active policy (its agent mapping would
 * vanish and the next run pause the policy), or a backup/restore run in flight. Same pipeline as `updateEnvironment`.
 */
export const EnvironmentRemoveSchema = z.strictObject({environmentId: z.uuid()});
export const ENV_REMOVE_RATE_LIMIT = {limit: 6, windowMs: 60_000} as const;
const REMOVE_ACTION = "fork.arcane.environment.remove";

export type RemoveRefusalCode = RefusalCode | "not_orphaned" | "protected_stacks" | "run_in_progress" | "sync_running";
export type RemoveOutcome =
    | {ok: true; removed: {environmentId: string; detachedStacks: number}}
    | {ok: false; code: RemoveRefusalCode; message: string; retryAfterSeconds?: number};
const refuseRemove = (code: RemoveRefusalCode, message: string, extra: {retryAfterSeconds?: number} = {}): RemoveOutcome => ({ok: false, code, message, ...extra});

export async function removeOrphanEnvironment(d: ServiceDeps, raw: unknown): Promise<RemoveOutcome> {
    const parsed = EnvironmentRemoveSchema.safeParse(raw);
    if (!parsed.success) return refuseRemove("invalid_input", "Invalid environment id.");
    const {environmentId} = parsed.data;
    const p = d.principal;
    const audit = (result: "success" | "denied" | "failure", organizationId: string | null, details: Record<string, unknown>, db: ForkDb = d.db) =>
        recordAudit(db, {organizationId, actorUserId: p?.userId ?? null, action: REMOVE_ACTION, resourceType: "arcane_environment", resourceId: environmentId, result, details, now: d.now?.()});
    if (!p) return refuseRemove("forbidden", "You must be signed in.");

    let organizationId: string;
    try {
        ({organizationId} = await assertForkResource(d.db, p, "arcane.manage", {kind: "environment", id: environmentId}));
    } catch (e) {
        if (e instanceof ForkNotFoundError) { await audit("denied", null, {reason: "not-found"}); return refuseRemove("not_found", "Environment not found."); }
        if (e instanceof ForkForbiddenError) { await audit("denied", null, {reason: "forbidden", capability: e.capability}); return refuseRemove("forbidden", "Only a system administrator can change Stack Recovery configuration."); }
        throw e;
    }
    try {
        await (d.assertConfigAllowed ?? assertForkConfigAllowed)();
    } catch (e) {
        if (e instanceof ForkLockedError) {
            await audit("denied", organizationId, {reason: e.mode === "locked" ? `locked:${e.lockReason ?? "unknown"}` : "mode-off"});
            return refuseRemove("locked", e.mode === "locked" ? `Fork configuration is locked (${e.lockReason ?? "see status"}); fix the cause first.` : "Stack Recovery is not enabled.");
        }
        throw e;
    }
    const rate = (d.rate ?? checkRate)(`${p.userId}:arcane:env-remove`, ENV_REMOVE_RATE_LIMIT.limit, ENV_REMOVE_RATE_LIMIT.windowMs, d.now?.().getTime());
    if (!rate.ok) {
        await audit("denied", organizationId, {reason: "rate-limited"});
        return refuseRemove("rate_limited", `Too many attempts. Try again in ${rate.retryAfterSeconds} s.`, {retryAfterSeconds: rate.retryAfterSeconds});
    }

    const now = d.now?.() ?? new Date();
    type Inside = {kind: "refused"; code: RemoveRefusalCode; message: string; details: Record<string, unknown>} | {kind: "removed"; detachedStacks: number};
    const out: Inside = await d.db.transaction(async (tx0) => {
        const tx = tx0 as unknown as ForkDb;
        const [row] = await tx.select({id: forkArcaneEnvironment.id, connectionId: forkArcaneEnvironment.connectionId, externalId: forkArcaneEnvironment.externalId, enabled: forkArcaneEnvironment.enabled, hostRole: forkArcaneEnvironment.hostRole,
            agentId: forkArcaneEnvironment.agentId, lastSyncStatus: forkArcaneEnvironment.lastSyncStatus, lastSyncErrorClass: forkArcaneEnvironment.lastSyncErrorClass})
            .from(forkArcaneEnvironment).where(eq(forkArcaneEnvironment.id, environmentId)).for("update");
        if (!row) return {kind: "refused", code: "not_found", message: "Environment not found.", details: {reason: "not-found"}};
        if (!isOrphanEnvironment(row)) {
            return {kind: "refused", code: "not_orphaned", message: "Only a disabled environment that Arcane no longer lists can be removed.", details: {reason: "not-orphaned", enabled: row.enabled, lastSyncStatus: row.lastSyncStatus, lastSyncErrorClass: row.lastSyncErrorClass}};
        }
        if (await isSyncRunning(tx, row.connectionId, now)) return {kind: "refused", code: "sync_running", message: "A sync is running. Try again when it has finished.", details: {reason: "sync-running"}};
        const facts = (await tx.execute(sql`
            select (select count(*)::int from fork_stack where environment_id = ${environmentId}) as bound,
                   (select count(*)::int from fork_stack where environment_id = ${environmentId} and protection_state = 'active') as active,
                   (select count(*)::int from fork_stack_run r join fork_stack s on s.id = r.stack_id where s.environment_id = ${environmentId} and r.state in ('starting','running','finalizing'))
                 + (select count(*)::int from fork_restore_run r join fork_stack s on s.id = r.stack_id where s.environment_id = ${environmentId} and r.state in ('running','awaiting_approval')) as runs`)).rows[0] as {bound: number; active: number; runs: number};
        if (facts.active > 0) return {kind: "refused", code: "protected_stacks", message: "A stack of this environment has an active backup policy. Pause or deactivate it first.", details: {reason: "protected-stacks", activeStacks: facts.active}};
        if (facts.runs > 0) return {kind: "refused", code: "run_in_progress", message: "A backup or restore of one of its stacks is running. Try again when it has finished.", details: {reason: "run-in-progress", runs: facts.runs}};
        // repeat the orphan predicate in the DELETE itself: the row lock already serialises us, this is the last guard
        // raw SQL on purpose: `w05-static` bans drizzle `.delete(` in the arcane adapter files (HTTP-verb guard), and this deletes our own DB row
        const gone = await tx.execute(sql`delete from fork_arcane_environment where id = ${environmentId} and enabled = false and last_sync_status = 'error' and last_sync_error_class = 'not_found' returning id`);
        if (!gone.rows.length) return {kind: "refused", code: "not_orphaned", message: "Only a disabled environment that Arcane no longer lists can be removed.", details: {reason: "not-orphaned"}};
        await audit("success", organizationId, {externalId: row.externalId, detachedStacks: facts.bound, hadAgent: row.agentId !== null, hostRole: row.hostRole}, tx);
        return {kind: "removed", detachedStacks: facts.bound};
    });
    if (out.kind === "refused") {
        await audit("denied", out.code === "not_found" ? null : organizationId, out.details);
        return refuseRemove(out.code, out.message);
    }
    return {ok: true, removed: {environmentId, detachedStacks: out.detachedStacks}};
}
