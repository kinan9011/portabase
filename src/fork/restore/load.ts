import {createHash} from "node:crypto";
import {and, desc, eq, gte, lte, sql} from "drizzle-orm";
import type {ForkPrincipal} from "@/fork/acl";
import {canonicalJson} from "@/fork/canonical";
import type {ForkDb} from "@/fork/db/handle";
import {forkArcaneEnvironment} from "@/fork/db/schema/arcane";
import {forkAgentEnrollment, forkAgentTask} from "@/fork/db/schema/agent-channel";
import {HostFactsResult} from "@/fork/restore-tasks/payload-schema";
import {forkRecoveryPoint, forkRecoveryPointArtifact} from "@/fork/db/schema/recovery";
import {forkStack, forkStackInventory, forkStackPolicy, forkStackSource} from "@/fork/db/schema/stack";
import {contentHash, parseInventoryStrict, type StackInventoryV1} from "@/fork/inventory/schema";
import {safeAbsPath} from "@/fork/inventory/labels";
import {SelectionSchema} from "@/fork/materialize/types";
import {RP_STATUSES} from "@/fork/recovery/status";
import denyRules from "@/fork/policy/compose-deny.json";
import {assertRunnerTarget} from "@/fork/runner/service";
import {agentAclAllows, readAgent} from "@/fork/upstream/agents";
import {PlanInputV1, type MappingsV1} from "./schema";
import {PLAN_VERSION, PLANNER_RULESET, type RestoreMode, type RestorePurpose} from "./vocab";

/**
 * DB-only input loader of the restore planner (W16). Reads NON-SECRET columns only, never storage, never the network, never a key:
 * recovery point + artifact facts, the stack's pinned inventory, the non-secret subset of the stack policy selection (sqlite file paths,
 * manual source paths — NEVER the upstream `databases` row, which may hold a password), the target agent's enrolment, and the target
 * environments' last-known facts (latest inventory of each stack they hold). Arch / free disk / image platforms (D-W16-8) come only from the agent's
 * `restore_host_facts` result (#141, `hostFacts` option); without one they stay `null`, so those checks stay honestly deferred to the agent.
 */
export const TARGET_FACTS_MAX_AGE_HOURS = 24;
const RP_VERIFIED = RP_STATUSES[2];
/** Hash of the shared deny rule file (the informational findings of a plan are tied to this exact rule set). */
export const DENY_RULES_SHA256 = createHash("sha256").update(canonicalJson(denyRules)).digest("hex");

/**
 * The non-secret subset of `fork_stack_policy.selection` the planner sees. `placement` (#140) carries the stored sqlite volume + relative path RAW (a half-set
 * entry gets `""` for the missing part), only for services with a valid agent-side sqlite path: the planner validates it exactly like `mappings.sqlite`.
 * A selection that does not parse yields nothing (as before).
 */
export function nonSecretSelection(raw: unknown): {sqlite: Record<string, string>; manual: string[]; placement: Record<string, {volume: string; relative_path: string}>} {
    const sqlite: Record<string, string> = {};
    const manual: string[] = [];
    const placement: Record<string, {volume: string; relative_path: string}> = {};
    const sel = SelectionSchema.safeParse(raw ?? {});
    if (sel.success) {
        for (const [svc, d] of Object.entries(sel.data.databases)) if (d.kind === "sqlite" && safeAbsPath(d.path)) {
            sqlite[svc] = d.path;
            if (d.volume !== undefined || d.relative_path !== undefined) placement[svc] = {volume: d.volume ?? "", relative_path: d.relative_path ?? ""};
        }
        for (const m of sel.data.manual) if (safeAbsPath(m.path)) manual.push(m.path);
    }
    return {sqlite, manual, placement};
}

/**
 * #141: newest usable host-facts answer at plan creation. The wizard asks right before planning, so seconds is normal; 10 min tolerates the slowest agent poll (300 s)
 * plus the agent's 2 min deadline. Older answers are more likely wrong about free space and the local image store. Once used, the plan pins the task (no age limit then).
 */
export const HOST_FACTS_MAX_AGE_MS = 10 * 60_000;
/** `latest`: plan creation (newest SUCCEEDED answer of the target's CURRENT enrolment within `maxAgeMs`). `pinned`: freshness re-check (exactly the task the plan used). */
export type HostFactsSelect = {latest: {maxAgeMs: number}} | {pinned: string};
type HostFacts = {source: {task_id: string; checked_at: string}; arch: string | null; free_disk_bytes: number | null; image_platforms: Record<string, string[]>};

/**
 * #141: the facts of ONE host-facts task, or `null` (= today's behaviour: every fact unknown). Only the newest candidate is considered (no fallback to an older one). The result
 * must parse the closed schema AND its echoed references must be exactly the signed payload (`payload_sha256` binds them: the encrypted payload is purged once final).
 * Only `present` images give platforms; absent / platform_unknown / docker_unavailable stay out, so they never make the arch check met or blocked.
 */
export async function loadHostFacts(db: ForkDb, a: {agentId: string; enrollId: string; now: Date; select: HostFactsSelect}): Promise<HostFacts | null> {
    const base = [eq(forkAgentTask.agentId, a.agentId), eq(forkAgentTask.enrollId, a.enrollId), eq(forkAgentTask.type, "restore_host_facts"), eq(forkAgentTask.status, "succeeded")];
    const where = "pinned" in a.select ? and(...base, eq(forkAgentTask.id, a.select.pinned))
        : and(...base, gte(forkAgentTask.finishedAt, new Date(a.now.getTime() - a.select.latest.maxAgeMs)), lte(forkAgentTask.finishedAt, a.now));
    const [t] = await db.select({id: forkAgentTask.id, result: forkAgentTask.result, finishedAt: forkAgentTask.finishedAt, payloadSha256: forkAgentTask.payloadSha256})
        .from(forkAgentTask).where(where).orderBy(desc(forkAgentTask.finishedAt), desc(forkAgentTask.seq)).limit(1); // same instant: the later-signed task (seq is monotonic per enrolment)
    if (!t?.finishedAt) return null;
    const r = HostFactsResult.safeParse(t.result);
    if (!r.success) return null;
    const asked = createHash("sha256").update(JSON.stringify({v: 1, images: r.data.images.map((i) => i.ref)}), "utf8").digest("hex");
    if (asked !== t.payloadSha256) return null;
    const image_platforms: Record<string, string[]> = {};
    for (const i of r.data.images) if (i.state === "present" && i.platforms) image_platforms[i.ref] = [...i.platforms];
    return {source: {task_id: t.id, checked_at: t.finishedAt.toISOString()}, arch: r.data.arch, free_disk_bytes: r.data.free_disk_bytes, image_platforms};
}

export type LoadRequest = {rpId: string; targetAgentId: string; purpose: RestorePurpose; mode: RestoreMode; mappings: MappingsV1};
export type LoadResult =
    | {ok: true; input: PlanInputV1; organizationId: string; stackId: string}
    | {ok: false; code: "not_found" | "rp_not_verified" | "rp_purged" | "invalid_input"};

function parseInv(raw: unknown): StackInventoryV1 | null {
    try { return parseInventoryStrict(raw); } catch { return null; }
}

export async function loadPlanInput(db: ForkDb, req: LoadRequest, o: {principal: ForkPrincipal | null; organizationId: string; now: Date; factsMaxAgeHours?: number; skipAgentAcl?: boolean; ignoreProject?: string; hostFacts?: HostFactsSelect}): Promise<LoadResult> {
    const [rp] = await db.select().from(forkRecoveryPoint).where(eq(forkRecoveryPoint.id, req.rpId));
    if (!rp) return {ok: false, code: "not_found"};
    const [stack] = await db.select().from(forkStack).where(eq(forkStack.id, rp.stackId));
    if (!stack || stack.organizationId !== o.organizationId) return {ok: false, code: "not_found"};
    if (rp.purgedAt !== null) return {ok: false, code: "rp_purged"};
    if (rp.status !== RP_VERIFIED) return {ok: false, code: "rp_not_verified"};

    // target agent: upstream ACL copy (D31); a foreign / deleted / unauthorised agent is indistinguishable from a missing one.
    // `skipAgentAcl` (freshness re-check only): the actor was authorised when the plan was created and the plan itself is authorised by its
    // own capability; the re-read must not depend on WHO asks, only on the agent still belonging to the organization.
    const agentRow = await readAgent(db, req.targetAgentId);
    if (!agentRow || agentRow.deleted) return {ok: false, code: "not_found"};
    const agentOk = o.skipAgentAcl ? !agentRow.foreignOrg && (agentRow.organizationId === null || agentRow.organizationId === o.organizationId) : agentAclAllows(o.principal, agentRow, o.organizationId);
    if (!agentOk) return {ok: false, code: "not_found"};

    // artifacts ⟕ sources (FK is SET NULL, D32: fall back to member_name == source_name inside the stack)
    const arts = await db.select().from(forkRecoveryPointArtifact).where(eq(forkRecoveryPointArtifact.rpId, rp.id));
    const sources = await db.select().from(forkStackSource).where(eq(forkStackSource.stackId, stack.id));
    const srcById = new Map(sources.map((s) => [s.id, s]));
    const srcByMember = new Map<string, typeof sources[number] | null>();
    for (const s of sources) srcByMember.set(s.memberName, srcByMember.has(s.memberName) ? null : s);
    const artifacts = arts.map((a) => {
        const s = (a.stackSourceId ? srcById.get(a.stackSourceId) : undefined) ?? srcByMember.get(a.sourceName) ?? null;
        return {
            id: a.id, source_name: a.sourceName, engine: a.engine, archive_kind: a.archiveKind, dump_format: a.dumpFormat, encrypted: a.encrypted,
            channel_id: a.channelId, channel_kind: a.channelKind, plaintext_sha256: a.plaintextSha256,
            plaintext_size: a.plaintextSize === null ? null : Number(a.plaintextSize), required: a.required, presence: a.presence,
            source: s ? {role: s.role, resource_key: s.resourceKey, dbms: s.dbms, member_name: s.memberName, covers_keys: s.coversKeys} : null,
        };
    });

    // pinned inventory of the RP
    let inventory: StackInventoryV1 | null = null;
    if (rp.inventoryVersion !== null) {
        const [row] = await db.select({inv: forkStackInventory.inventory}).from(forkStackInventory).where(and(eq(forkStackInventory.stackId, stack.id), eq(forkStackInventory.version, rp.inventoryVersion)));
        inventory = row ? parseInv(row.inv) : null;
    }

    // non-secret subset of the policy selection (the upstream `databases` row is never read)
    const [policy] = await db.select({selection: forkStackPolicy.selection}).from(forkStackPolicy).where(eq(forkStackPolicy.stackId, stack.id));
    const {sqlite, manual, placement} = nonSecretSelection(policy?.selection);

    // target: enrolment, environments, last-known facts
    const [enr] = await db.select({enabled: forkAgentEnrollment.enabled, revokedAt: forkAgentEnrollment.revokedAt, capabilities: forkAgentEnrollment.capabilities, enrollId: forkAgentEnrollment.enrollId}).from(forkAgentEnrollment).where(eq(forkAgentEnrollment.agentId, agentRow.id));
    // #141: bound to the CURRENT enrolment (a re-enrolled agent may be another machine)
    const hf = enr && o.hostFacts ? await loadHostFacts(db, {agentId: agentRow.id, enrollId: enr.enrollId, now: o.now, select: o.hostFacts}) : null;
    const envs = await db.select().from(forkArcaneEnvironment).where(eq(forkArcaneEnvironment.agentId, agentRow.id));
    const maxAgeMs = (o.factsMaxAgeHours ?? TARGET_FACTS_MAX_AGE_HOURS) * 3_600_000;
    const envIds = envs.map((e) => e.id);
    const facts = {projects: new Set<string>(), volumes: new Set<string>(), networks: new Set<string>(), ports: new Map<string, {port: number; protocol: "tcp" | "udp"}>(), binds: new Set<string>(), hashes: new Set<string>()};
    if (envIds.length > 0) {
        const held = await db.execute(sql`
            select s.id as stack_id, s.compose_project, i.content_hash, i.inventory
              from fork_stack s
              left join lateral (select content_hash, inventory from fork_stack_inventory where stack_id = s.id order by version desc limit 1) i on true
             where s.environment_id in (${sql.join(envIds.map((id) => sql`${id}::uuid`), sql`, `)})`);
        for (const r of held.rows as {stack_id: string; compose_project: string; content_hash: string | null; inventory: unknown}[]) {
            if (o.ignoreProject && r.compose_project === o.ignoreProject) continue; // W18a D-8: the project an ACTIVE run of this very plan created on the target is not a collision
            facts.projects.add(r.compose_project);
            const inv = r.inventory ? parseInv(r.inventory) : null;
            if (!inv) continue;
            facts.hashes.add(r.content_hash ?? contentHash(inv));
            const own = req.mode === "existing_stack" && (r.stack_id === stack.id || r.compose_project === stack.composeProject);
            for (const v of inv.volumes) facts.volumes.add(v.name);
            for (const m of inv.mounts) if (m.kind === "named_volume" && m.volume_name) facts.volumes.add(m.volume_name);
            if (own) continue; // the stack being replaced does not collide with itself (networks / ports / binds); its volumes are what gets replaced
            for (const n of inv.networks) facts.networks.add(n.name);
            for (const s of inv.services) for (const p of s.ports) if (p.published && p.published > 0) facts.ports.set(`${p.published}/${p.protocol}`, {port: p.published, protocol: p.protocol});
            for (const m of inv.mounts) { const hp = m.kind === "bind" ? safeAbsPath(m.host_path_hint) : null; if (hp) facts.binds.add(hp); }
        }
    }

    const parsed = PlanInputV1.safeParse({
        planner: {version: PLAN_VERSION, ruleset: PLANNER_RULESET, deny_rules_sha256: DENY_RULES_SHA256},
        purpose: req.purpose, mode: req.mode, mappings: req.mappings,
        rp: {
            id: rp.id, stack_id: rp.stackId, stack_name: rp.stackName, sequence: Number(rp.sequence), rp_status: rp.status, purged: rp.purgedAt !== null,
            manifest_sha256: rp.manifestSha256, manifest_sig_kid: rp.manifestSigKid, verified_at: rp.verifiedAt ? rp.verifiedAt.toISOString() : null,
            inventory_version: rp.inventoryVersion, inventory_hash: rp.inventoryHash, consistency_level: rp.consistencyLevel,
        },
        artifacts, inventory, inventory_content_hash: inventory ? contentHash(inventory) : null,
        stack: {id: stack.id, compose_project: stack.composeProject, environment_id: stack.environmentId, contains_personal_data: stack.containsPersonalData, test_restore_opt_in: stack.testRestoreOptInAt !== null, mirror_opt_in: stack.mirrorOptInAt !== null},
        selection: {sqlite, manual_paths: manual, ...(Object.keys(placement).length > 0 ? {sqlite_placement: placement} : {})},
        target: {
            agent_id: agentRow.id, agent_name: agentRow.name, archived: agentRow.archived,
            runner_eligible: req.purpose === "mirror" ? (await assertRunnerTarget(db, agentRow.id)).ok : false,
            enrollment: enr ? {enabled: enr.enabled, revoked: enr.revokedAt !== null, capabilities: enr.capabilities} : null,
            environments: envs.map((e) => ({
                id: e.id, name: e.name, host_role: e.hostRole, allowed_path_roots: e.allowedPathRoots,
                facts_fresh: e.lastSyncStatus === "ok" && e.lastSyncAt !== null && o.now.getTime() - e.lastSyncAt.getTime() <= maxAgeMs,
            })),
            same_environment: stack.environmentId !== null && envIds.includes(stack.environmentId),
            facts: {
                projects: [...facts.projects], volumes: [...facts.volumes], networks: [...facts.networks], published_ports: [...facts.ports.values()], bind_paths: [...facts.binds],
                inventory_hashes: [...facts.hashes], arch: hf?.arch ?? null, free_disk_bytes: hf?.free_disk_bytes ?? null, image_platforms: hf ? hf.image_platforms : null,
            },
            ...(hf ? {host_facts: hf.source} : {}),
        },
    });
    if (!parsed.success) return {ok: false, code: "invalid_input"};
    return {ok: true, input: parsed.data, organizationId: stack.organizationId, stackId: stack.id};
}
