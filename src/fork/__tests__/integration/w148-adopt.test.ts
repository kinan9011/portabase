import {rmSync} from "node:fs";
import type {Pool} from "pg";
import {afterAll, beforeAll, beforeEach, describe, expect, it} from "vitest";
import type {ForkPrincipal} from "@/fork/acl";
import {contentHash, type StackInventoryV1} from "@/fork/inventory/schema";
import type {MaterializeDeps} from "@/fork/materialize/apply";
import {ForkLockedError} from "@/fork/mode";
import {adoptRestoredStack, previewAdoption, type AdoptResult} from "@/fork/restore-run/adopt";
import {getRestoreRunView} from "@/fork/restore-run/view";
import {cleanInventory} from "@/fork/__tests__/w09-fixtures";
import {freshForkDb, seedEnvironment, seedOrg, type W04Db} from "@/fork/__tests__/w04-helpers";
import {testKeypair} from "@/fork/__tests__/w14-fixtures";
import {seedUser} from "@/fork/__tests__/w16-world";
import {harness, CAPS, type Harness} from "@/fork/__tests__/w18a-world";
import {adminUser, newKek, seedW17World, type W17} from "@/fork/__tests__/w17-world";

/**
 * #148 "Protect this stack again" against a real Postgres: a REAL restore run (fake agent made of the real channel functions) onto a new machine, the restored
 * stack discovered there, then adopt. Happy path, idempotency (sequential + a real race), ACL, every precondition, audit (redacted, no password).
 */
let t: W04Db; let pool: Pool; let kek: string; let org: string; let otherOrg: string; let admin: string; let h: Harness;
const key = testKeypair();
const KEY = Buffer.alloc(32, 9);
const PW = "PW-CANARY-148";
const SCHEDULE = {preset: "daily", timezone: "Europe/Berlin", hour: 2, minute: 30};
const RETENTION = {keep_last: 5, daily: 7, weekly: 4, monthly: 6, yearly: 1};

beforeAll(async () => {
    t = await freshForkDb(); pool = t.pool; kek = newKek(); org = await seedOrg(pool); otherOrg = await seedOrg(pool, "other"); admin = await adminUser(pool);
    await pool.query("insert into settings (name, encryption) values ('w148', true)");
});
afterAll(async () => { await t?.drop(); rmSync(kek, {recursive: true, force: true}); });
beforeEach(() => { h = harness(t, kek, key, org); h.reset(); });

const q = async (s: string, a: unknown[] = []) => (await pool.query(s, a)).rows as Record<string, any>[];
/** system admin AND org owner: the materializer also applies the upstream agent ACL (D31) */
const sysOwner = async (): Promise<ForkPrincipal> => ({userId: await seedUser(pool, "admin"), systemRole: "admin", memberships: [{organizationId: org, role: "owner"}]});
const deps = (p: ForkPrincipal | null, over: Partial<MaterializeDeps> = {}): MaterializeDeps => ({db: t.db, principal: p, masterKey: async () => KEY, assertConfigAllowed: async () => undefined, rate: () => ({ok: true}), ...over});

/** Restored inventory: project app2, volume renamed by the restore, a postgres `db` service, compose dir under the restore root. */
function restoredInv(project = "app2"): StackInventoryV1 {
    const inv = cleanInventory({stack: {compose_project: project, display_name: project, compose_read: "arcane_compose", working_dir_hint: `/srv/restore/${project}`, config_files_hint: [`/srv/restore/${project}/compose.yml`]}});
    inv.mounts = inv.mounts.map((m) => (m.kind === "named_volume" ? {...m, volume_name: `${project}_data`} : {...m, host_path_hint: `/srv/restore/${project}/uploads`}));
    inv.volumes = [{name: `${project}_data`, driver: "local", in_use_by: ["web"], ownership: "stack_owned"}];
    inv.env_files = [];
    inv.services.push({name: "db", state: "running", image: {ref: "postgres:16", pinned: false, built_locally: false}, ports: [], networks: [], mounts: [], env_keys: [], database_hint: {engine: "postgresql", basis: "image"}});
    return inv;
}

type Scene = {w: W17; runId: string; chan: string; target: string | null};
/** A succeeded restore of `app` onto the new machine as `app2`; the old stack protected; optionally the restored stack already discovered (synced) there. */
async function scene(o: {discover?: boolean; sourcePolicy?: boolean; extraEnvBeforePlan?: boolean} = {}): Promise<Scene> {
    const w = await seedW17World(t, kek, key, admin, {org, caps: CAPS, hostRole: "test"});
    await q("update agents set version='1.25.2', last_contact=now() where id=$1", [w.agent]);
    await q("update fork_arcane_environment set enabled=true where id=$1", [w.tgtEnv]);
    if (o.extraEnvBeforePlan) {
        const e2 = await seedEnvironment(pool, w.conn, w.agent, w.agentName, `tgt2-${Math.random().toString(36).slice(2, 8)}`);
        await q("update fork_arcane_environment set host_role='test', last_sync_status='ok', last_sync_at=now() + interval '2 days', enabled=true where id=$1", [e2]);
    }
    const starter = await h.user("admin");
    const d = h.deps(w, starter);
    const s = await h.start(d, await h.plan(w, {mappings: {target_project: "app2"}}), {confirm: "RESTORE app2"});
    if (!s.ok) throw new Error(`start: ${s.code}`);
    const r = await h.drive(d, w, s.runId);
    expect(r.state).toBe("succeeded");
    const chan = (await q("select id from storage_channel where organization_id=$1 and provider='s3' order by created_at desc limit 1", [org]))[0].id as string;
    if (o.sourcePolicy !== false) {
        await q(`insert into fork_stack_policy (stack_id, selection, storage_channel_ids, schedule, policy, activated_at, activated_by, accepted_exclusions)
                 values ($1,$2,$3,$4,$5,now(),'u',$6) on conflict (stack_id) do nothing`,
            [w.stack, JSON.stringify({includeKeys: ["volume:app_data"], excludeKeys: ["dir:/srv/app/gone"], databases: {db: {kind: "dump", host: "db", port: 5432, username: "app", database: "app"}}}), [chan], JSON.stringify(SCHEDULE), JSON.stringify(RETENTION), ["volume:app_data"]]);
    }
    const target = o.discover === false ? null : await discover(w);
    return {w, runId: s.runId, chan, target};
}
async function discover(w: W17, project = "app2", withInventory = true): Promise<string> {
    const id = (await q("insert into fork_stack (organization_id, environment_id, environment_name, compose_project, display_name, runtime_state) values ($1,$2,$4,$3,$3,'running') returning id", [org, w.tgtEnv, project, `new-${w.agentName}`]))[0].id as string; // stack Project names derive from the environment name: unique per scene
    if (withInventory) { const inv = restoredInv(project); await q("insert into fork_stack_inventory (stack_id, version, content_hash, inventory) values ($1,1,$2,$3)", [id, contentHash(inv), JSON.stringify(inv)]); }
    return id;
}
const sourcesOf = (stackId: string) => q("select resource_key, status, database_id from fork_stack_source where stack_id=$1 order by resource_key", [stackId]);
const policyOf = async (stackId: string) => (await q("select * from fork_stack_policy where stack_id=$1", [stackId]))[0];
const adoptAudits = (runId: string) => q("select result, redacted_details d from fork_audit_event where action='fork.restore_run.adopt' and resource_id=$1 order by seq", [runId]);
const refused = (r: AdoptResult | {ok: boolean}) => { if (r.ok) throw new Error("expected a refusal"); return r as Extract<AdoptResult, {ok: false}>; };
/** temporarily change the run row, run `fn`, put it back */
async function withRun(runId: string, set: string, args: unknown[], fn: () => Promise<void>) {
    const before = (await q("select state, reason, purpose, mode, verification, target_agent_id, plan_hash, stack_id from fork_restore_run where id=$1", [runId]))[0];
    await q(`update fork_restore_run set ${set} where id=$1`, [runId, ...args]);
    try { await fn(); } finally {
        await q("update fork_restore_run set state=$2, reason=$3, purpose=$4, mode=$5, verification=$6, target_agent_id=$7, plan_hash=$8, stack_id=$9 where id=$1",
            [runId, before.state, before.reason, before.purpose, before.mode, before.verification, before.target_agent_id, before.plan_hash, before.stack_id]);
    }
}

describe("#148 adopt: happy path through the W11 activation (one binding path)", () => {
    it("preview → adopt binds the restored stack on the new machine with the old schedule/retention/channels; the old stack is untouched; audited without the password", async () => {
        const sc = await scene();
        const p = await sysOwner();
        const oldSources = await sourcesOf(sc.w.stack);
        const oldPolicy = await policyOf(sc.w.stack);

        const v0 = await getRestoreRunView(h.deps(sc.w, p), {runId: sc.runId});
        expect(v0.ok && v0.view.adoption).toEqual({state: "available", reason: null, targetStackId: sc.target, allowed: true});

        const pv = await previewAdoption(deps(p), {runId: sc.runId});
        if (!pv.ok) throw new Error(`preview: ${pv.reason ?? pv.code}`);
        expect(pv.preview).toMatchObject({targetStackId: sc.target, targetStackName: "app2", verification: "started", schedule: {preset: "daily", timezone: "Europe/Berlin"}, keepLast: 5, channels: 1, needsPassword: ["db"], dockerConfirmed: true,
            notCarried: {keys: ["dir:/srv/app/gone"], databases: [], manual: 0, accepted: 0, stop: 0}});
        expect(pv.preview.sources.map((s) => s.role).sort()).toEqual(["compose", "db", "volume"]); // the uploads bind sits inside the compose dir: covered by it
        expect(await sourcesOf(sc.target!)).toEqual([]); // preview writes nothing

        // the DB credential is not copied from the old machine: asked for, refused without it
        const noPw = refused(await adoptRestoredStack(deps(p), {runId: sc.runId}));
        expect(noPw).toMatchObject({code: "refused", reason: "secret_required", services: ["db"]});
        expect(await policyOf(sc.target!)).toBeUndefined();

        const r = await adoptRestoredStack(deps(p), {runId: sc.runId, secrets: {db: PW}});
        expect(r).toMatchObject({ok: true, targetStackId: sc.target, created: 3, deferred: 0});
        if (!r.ok) return;
        expect(r.nextRun).toMatch(/^\d{4}-\d\d-\d\dT/);
        const tp = await policyOf(sc.target!);
        expect(tp.activated_at).not.toBeNull();
        expect(tp.deactivated_at).toBeNull();
        expect(tp.schedule).toMatchObject(SCHEDULE);
        expect(tp.policy).toEqual(RETENTION);
        expect(tp.storage_channel_ids).toEqual([sc.chan]);
        expect(tp.selection).toMatchObject({includeKeys: ["volume:app2_data"], excludeKeys: [], databases: {db: {kind: "dump", host: "db"}}});
        expect(tp.accepted_exclusions).toEqual(["volume:app2_data"]);
        const ts = await sourcesOf(sc.target!);
        expect(ts.map((s) => s.resource_key)).toEqual(["db:db", "dir:/srv/restore/app2", "volume:app2_data"]);
        expect(ts.filter((s) => s.database_id !== null)).toHaveLength(3);
        expect(ts.find((s) => s.resource_key === "volume:app2_data")?.status).toBe("canary"); // Docker evidence = the run's compose up; still ONE canary
        expect((await q("select protection_state from fork_stack where id=$1", [sc.target]))[0].protection_state).toBe("active");
        // upstream rows are on the NEW machine's agent
        expect((await q("select distinct agent_id from databases where id = any($1::uuid[])", [ts.map((s) => s.database_id)])).map((x) => x.agent_id)).toEqual([sc.w.agent]);
        // old stack untouched (sources not deleted, policy unchanged)
        expect(await sourcesOf(sc.w.stack)).toEqual(oldSources);
        const op = await policyOf(sc.w.stack);
        expect({a: op.activated_at, d: op.deactivated_at, s: op.selection, u: op.updated_at}).toEqual({a: oldPolicy.activated_at, d: oldPolicy.deactivated_at, s: oldPolicy.selection, u: oldPolicy.updated_at});

        const audits = await adoptAudits(sc.runId);
        expect(audits.map((a) => a.result)).toEqual(["denied", "success"]);
        expect(audits[0].d).toMatchObject({reason: "secret_required", sourceStackId: sc.w.stack, targetStackId: sc.target});
        expect(audits[1].d).toMatchObject({sourceStackId: sc.w.stack, targetStackId: sc.target, sourcesCreated: 3, deferred: 0, verification: "started", notCarried: {items: 1, databases: 0, manual: 0, accepted: 0, stop: 0}});
        const all = JSON.stringify(await q("select * from fork_audit_event"));
        expect(all).not.toContain(PW);

        const v1 = await getRestoreRunView(h.deps(sc.w, p), {runId: sc.runId});
        expect(v1.ok && v1.view.adoption).toEqual({state: "protected", reason: null, targetStackId: sc.target, allowed: true});
    });
});

describe("#148 adopt: idempotent, never duplicate sources", () => {
    it("a second adopt is refused already_protected; preview too; the source count does not change", async () => {
        const sc = await scene();
        const p = await sysOwner();
        expect((await adoptRestoredStack(deps(p), {runId: sc.runId, secrets: {db: PW}})).ok).toBe(true);
        const n = (await sourcesOf(sc.target!)).length;
        expect(refused(await adoptRestoredStack(deps(p), {runId: sc.runId, secrets: {db: PW}}))).toMatchObject({code: "refused", reason: "already_protected"});
        expect(refused(await previewAdoption(deps(p), {runId: sc.runId}))).toMatchObject({reason: "already_protected"});
        expect((await sourcesOf(sc.target!)).length).toBe(n);
    });
    it("a real race (two adopts at once): exactly one ok, the other already_protected, same sources as one adopt", async () => {
        const sc = await scene();
        const p = await sysOwner();
        const rs = await Promise.all([adoptRestoredStack(deps(p), {runId: sc.runId, secrets: {db: PW}}), adoptRestoredStack(deps(p), {runId: sc.runId, secrets: {db: PW}})]);
        expect(rs.map((r) => (r.ok ? "ok" : `${r.code}:${r.reason}`)).sort()).toEqual(["ok", "refused:already_protected"]);
        expect(rs.filter((r) => !r.ok).map((r) => (r as {reason?: string}).reason)).toEqual(["already_protected"]);
        const src = await sourcesOf(sc.target!);
        expect(src).toHaveLength(3);
        expect(new Set(src.map((s) => s.database_id)).size).toBe(3);
        expect((await q("select count(*)::int n from databases where agent_id=$1 and deleted_at is null and id = any($2::uuid[])", [sc.w.agent, src.map((s) => s.database_id)]))[0].n).toBe(3);
    });
    it("the under-lock re-check refuses when the target became protected after the first check", async () => {
        const sc = await scene();
        const p = await sysOwner();
        // simulate the winner of a race committing between the pre-check and the lock: activate the target policy as soon as the lock is requested
        let flipped = false;
        const db = new Proxy(t.db, {get(target, prop, recv) {
            if (prop === "transaction" && !flipped) return async (fn: (tx: unknown) => Promise<unknown>) => { flipped = true; await q("insert into fork_stack_policy (stack_id, activated_at, activated_by) values ($1, now(), 'other')", [sc.target]); return target.transaction(fn as never); };
            return Reflect.get(target, prop, recv);
        }});
        expect(refused(await adoptRestoredStack(deps(p, {db: db as typeof t.db}), {runId: sc.runId, secrets: {db: PW}}))).toMatchObject({reason: "already_protected"});
        expect(flipped).toBe(true);
        expect(await sourcesOf(sc.target!)).toEqual([]);
    });
});

describe("#148 adopt: ACL (system admin on the run and on the old stack; foreign ⇒ identical not_found)", () => {
    it("signed out, org owner, org admin ⇒ forbidden; member of another org and an unknown run ⇒ not_found; nothing written; denials audited", async () => {
        const sc = await scene();
        const owner = await h.user("owner"); const orgAdmin = await h.user("admin");
        const foreign: ForkPrincipal = {userId: await seedUser(pool), systemRole: "user", memberships: [{organizationId: otherOrg, role: "owner"}]};
        expect(refused(await adoptRestoredStack(deps(null), {runId: sc.runId}))).toMatchObject({code: "forbidden"});
        for (const pr of [owner, orgAdmin]) {
            expect(refused(await adoptRestoredStack(deps(pr), {runId: sc.runId, secrets: {db: PW}}))).toEqual({ok: false, code: "forbidden"});
            expect(refused(await previewAdoption(deps(pr), {runId: sc.runId}))).toEqual({ok: false, code: "forbidden"});
        }
        expect(refused(await adoptRestoredStack(deps(foreign), {runId: sc.runId}))).toEqual({ok: false, code: "not_found"});
        expect(refused(await adoptRestoredStack(deps(await sysOwner()), {runId: h.randomUUID()}))).toEqual({ok: false, code: "not_found"});
        expect(refused(await adoptRestoredStack(deps(await sysOwner()), {runId: "nope"}))).toEqual({ok: false, code: "invalid_input"});
        expect(refused(await adoptRestoredStack(deps(await sysOwner()), {runId: sc.runId, extra: 1}))).toEqual({ok: false, code: "invalid_input"});
        expect(await sourcesOf(sc.target!)).toEqual([]);
        expect((await adoptAudits(sc.runId)).map((a) => [a.result, a.d.reason])).toEqual([["denied", "forbidden"], ["denied", "forbidden"], ["denied", "not_found"]]);
        // the run view tells the org admin they may not (no button), without hiding the state
        const v = await getRestoreRunView(h.deps(sc.w, orgAdmin), {runId: sc.runId});
        expect(v.ok && v.view.adoption).toMatchObject({state: "available", allowed: false});
    });
    it("the old stack is checked too: a run pointing at another organization's stack is not_found", async () => {
        const sc = await scene();
        const foreignStack = (await q("insert into fork_stack (organization_id, environment_name, compose_project, display_name) values ($1,'x','foreign','foreign') returning id", [otherOrg]))[0].id;
        await withRun(sc.runId, "stack_id=$2", [foreignStack], async () => {
            expect(refused(await adoptRestoredStack(deps(await sysOwner()), {runId: sc.runId, secrets: {db: PW}}))).toEqual({ok: false, code: "not_found"});
        });
    });
    it("the target's upstream agent ACL still applies: a system admin who is not an org admin is refused by the activation", async () => {
        const sc = await scene();
        const sysOnly: ForkPrincipal = {userId: await seedUser(pool, "admin"), systemRole: "admin", memberships: []};
        expect(refused(await adoptRestoredStack(deps(sysOnly), {runId: sc.runId, secrets: {db: PW}}))).toMatchObject({code: "forbidden", reason: "agent_unavailable"});
        expect(await policyOf(sc.target!)).toBeUndefined();
    });
    it("locked configuration ⇒ locked; rate limited ⇒ rate_limited; neither writes", async () => {
        const sc = await scene();
        const p = await sysOwner();
        expect(refused(await adoptRestoredStack(deps(p, {assertConfigAllowed: async () => { throw new ForkLockedError("locked", "self_check_failed" as never); }}), {runId: sc.runId, secrets: {db: PW}}))).toMatchObject({code: "locked"});
        expect(refused(await adoptRestoredStack(deps(p, {rate: () => ({ok: false, retryAfterSeconds: 7})}), {runId: sc.runId, secrets: {db: PW}}))).toMatchObject({code: "rate_limited", retryAfterSeconds: 7});
        expect(await policyOf(sc.target!)).toBeUndefined();
    });
});

describe("#148 adopt: every precondition is a closed refusal", () => {
    it("run-level: not succeeded, test restore, partial restore, nothing started, target agent unset / archived / deleted, plan hash wrong", async () => {
        const sc = await scene();
        const p = await sysOwner();
        const expectReason = async (reason: string) => {
            expect(refused(await adoptRestoredStack(deps(p), {runId: sc.runId, secrets: {db: PW}}))).toMatchObject({code: "refused", reason});
            expect(refused(await previewAdoption(deps(p), {runId: sc.runId}))).toMatchObject({code: "refused", reason});
        };
        await withRun(sc.runId, "state='failed', reason='stale'", [], () => expectReason("run_not_succeeded"));
        await withRun(sc.runId, "purpose='test_restore'", [], () => expectReason("purpose_not_eligible"));
        await withRun(sc.runId, "mode='selective'", [], () => expectReason("mode_not_eligible"));
        await withRun(sc.runId, "verification='data_only'", [], () => expectReason("no_compose"));
        await withRun(sc.runId, "target_agent_id=null", [], () => expectReason("target_agent_gone"));
        await withRun(sc.runId, "plan_hash=$2", ["f".repeat(64)], () => expectReason("plan_invalid"));
        await q("update agents set is_archived=true where id=$1", [sc.w.agent]);
        await expectReason("target_agent_gone");
        await q("update agents set is_archived=false, deleted_at=now() where id=$1", [sc.w.agent]);
        await expectReason("target_agent_gone");
        await q("update agents set deleted_at=null where id=$1", [sc.w.agent]);
        expect((await previewAdoption(deps(p), {runId: sc.runId})).ok).toBe(true); // back to eligible
        expect(await policyOf(sc.target!)).toBeUndefined();
        const v = await getRestoreRunView(h.deps(sc.w, p), {runId: sc.runId});
        expect(v.ok && v.view.adoption?.state).toBe("available");
    });
    it("verified_by_probe is not required: a 'started' run is eligible (and verified_by_probe is too)", async () => {
        const sc = await scene();
        const p = await sysOwner();
        await withRun(sc.runId, "verification='verified_by_probe'", [], async () => {
            const pv = await previewAdoption(deps(p), {runId: sc.runId});
            expect(pv.ok && pv.preview.verification).toBe("verified_by_probe");
        });
    });
    it("stack-level: not discovered yet; discovered without inventory; old stack never protected / deactivated", async () => {
        const sc = await scene({discover: false, sourcePolicy: false});
        const p = await sysOwner();
        expect(refused(await adoptRestoredStack(deps(p), {runId: sc.runId}))).toMatchObject({reason: "target_stack_not_found"});
        const v = await getRestoreRunView(h.deps(sc.w, p), {runId: sc.runId});
        expect(v.ok && v.view.adoption).toEqual({state: "unavailable", reason: "target_stack_not_found", targetStackId: null, allowed: true});
        // an environment re-mapped to another agent since the plan is not the new machine any more
        const target = await discover(sc.w, "app2", false);
        await q("update fork_arcane_environment set agent_id=null where id=$1", [sc.w.tgtEnv]);
        expect(refused(await adoptRestoredStack(deps(p), {runId: sc.runId}))).toMatchObject({reason: "target_stack_not_found"});
        await q("update fork_arcane_environment set agent_id=$2 where id=$1", [sc.w.tgtEnv, sc.w.agent]);
        expect(refused(await adoptRestoredStack(deps(p), {runId: sc.runId}))).toMatchObject({reason: "source_not_protected"});
        await q("insert into fork_stack_policy (stack_id, activated_at, activated_by, deactivated_at) values ($1, now(), 'u', now())", [sc.w.stack]);
        expect(refused(await adoptRestoredStack(deps(p), {runId: sc.runId}))).toMatchObject({reason: "source_not_protected"});
        await q("update fork_stack_policy set deactivated_at=null, schedule=$2, policy=$3, storage_channel_ids=$4 where stack_id=$1", [sc.w.stack, JSON.stringify(SCHEDULE), JSON.stringify(RETENTION), [sc.chan]]);
        expect(refused(await adoptRestoredStack(deps(p), {runId: sc.runId}))).toMatchObject({reason: "no_inventory"});
        expect(refused(await previewAdoption(deps(p), {runId: sc.runId}))).toMatchObject({reason: "no_inventory"});
        expect(await sourcesOf(target)).toEqual([]);
    });
    it("a stack of another organization in the new machine's environment is never the target", async () => {
        const sc = await scene({discover: false});
        await q("insert into fork_stack (organization_id, environment_id, environment_name, compose_project, display_name) values ($1,$2,'x','app2','app2')", [otherOrg, sc.w.tgtEnv]);
        expect(refused(await adoptRestoredStack(deps(await sysOwner()), {runId: sc.runId}))).toMatchObject({reason: "target_stack_not_found"});
    });
        it("same stack: the restore went back onto the old stack itself", async () => {
        const sc = await scene({discover: false});
        await q("update fork_stack set environment_id=$2, compose_project='app2' where id=$1", [sc.w.stack, sc.w.tgtEnv]);
        expect(refused(await adoptRestoredStack(deps(await sysOwner()), {runId: sc.runId}))).toMatchObject({reason: "same_stack"});
    });
    it("ambiguous: two environments of the new machine both have the project", async () => {
        const sc = await scene({discover: false, extraEnvBeforePlan: true});
        const envs = (await q("select id from fork_arcane_environment where agent_id=$1", [sc.w.agent])).map((e) => e.id as string);
        expect(envs).toHaveLength(2);
        for (const e of envs) await q("insert into fork_stack (organization_id, environment_id, environment_name, compose_project, display_name) values ($1,$2,'x','app2','app2')", [org, e]);
        expect(refused(await adoptRestoredStack(deps(await sysOwner()), {runId: sc.runId}))).toMatchObject({reason: "target_ambiguous"});
    });
    it("activation refusals pass through as closed reasons (encryption off)", async () => {
        const sc = await scene();
        await q("update settings set encryption=false where name='w148'");
        try {
            expect(refused(await adoptRestoredStack(deps(await sysOwner()), {runId: sc.runId, secrets: {db: PW}}))).toEqual({ok: false, code: "refused", reason: "encryption_required"});
        } finally { await q("update settings set encryption=true where name='w148'"); }
        expect(await policyOf(sc.target!)).toBeUndefined();
    });
});
