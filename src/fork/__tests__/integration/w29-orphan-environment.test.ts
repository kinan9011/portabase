import {createHash} from "node:crypto";
import {mkdtemp} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it} from "vitest";
import {RAW} from "@/fork/__tests__/discovered-fixtures";
import {type FakeArcane, MIN_PERMS, startFakeArcane} from "@/fork/__tests__/fake-arcane";
import {freshForkDb, seedOrg, seedRp, seedStack, type W04Db} from "@/fork/__tests__/w04-helpers";
import {type ForkPrincipal} from "@/fork/acl";
import type {ServiceDeps} from "@/fork/arcane/connection-service";
import {ENV_REMOVE_RATE_LIMIT, removeOrphanEnvironment, type RemoveOutcome} from "@/fork/arcane/environment-service";
import {insertConnectionWithSecret} from "@/fork/db/dto";
import {type SyncDeps, type SyncResult, type SyncRun, syncConnection} from "@/fork/discovery/sync";
import {leaseName} from "@/fork/discovery/sync-state";
import {ForkLockedError} from "@/fork/mode";
import {acquireLease} from "@/fork/locks";
import {parseAllowlist} from "@/fork/net/guard";
import {resetRateLimits} from "@/fork/net/rate-limit";

/**
 * #231 (W29-f2): removing an orphan Arcane environment row. DB behaviour that matters: refusal reasons leave EVERYTHING untouched,
 * stacks/inventory/recovery points survive (FK SET NULL = detach), the audit row is written, and the next sync is no longer `partial`.
 * Needs the throwaway Postgres (`FORK_TEST_DATABASE_URL`) like every integration test.
 */
const USER = "00000000-0000-4000-8000-0000000000aa";
const P = (systemRole: string | null, ...m: [string, string][]): ForkPrincipal => ({userId: USER, systemRole, memberships: m.map(([organizationId, role]) => ({organizationId, role}))});
const noSleep = async () => {};
const q = (s: string, p: unknown[] = []) => w.pool.query(s, p);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

let w: W04Db;
let org: string;
let other: string;
let kekDir: string;
let fake: FakeArcane;
let conn: string;
const clock = new Date("2026-11-07T10:00:00Z");
const lists = () => ({containers: clone(RAW.containers.data), volumes: clone(RAW.volumes.data), networks: clone(RAW.networks.data), images: clone(RAW.images.data), projects: clone(RAW.projects.data)});
const syncDeps = (): SyncDeps => ({db: w.db, kekDir, allowlist: parseAllowlist("127.0.0.1"), sleep: noSleep, now: () => clock});
const deps = (principal: ForkPrincipal | null, extra: Partial<ServiceDeps> = {}): ServiceDeps => ({db: w.db, principal, assertConfigAllowed: async () => {}, now: () => clock, ...extra});
const admin = () => P("admin", [org, "owner"]);
const ran = (r: SyncResult): SyncRun => { if (r.kind !== "ran") throw new Error(`skipped: ${r.reason}`); return r.run; };
const okOut = (o: RemoveOutcome) => { if (!o.ok) throw new Error(`expected ok, got ${o.code}: ${o.message}`); return o; };
const code = (o: RemoveOutcome) => (o.ok ? "ok" : o.code);
const envId = async (ext: string) => (await q("select id from fork_arcane_environment where external_id=$1", [ext])).rows[0]?.id as string | undefined;
const envCount = async () => Number((await q("select count(*) n from fork_arcane_environment")).rows[0].n);
// fork_audit_event is append-only and shared by the whole file: only look at rows written since the current test began
let auditBase = 0;
const audits = async () => (await q("select actor_user_id, result, organization_id, redacted_details d from fork_audit_event where action='fork.arcane.environment.remove' and seq > $1 order by seq", [auditBase])).rows;

/** A second, orphaned row next to the live env "0": disabled, marked gone exactly as `reconcileEnvironments` marks it. */
async function seedOrphan(o: {enabled?: boolean; status?: string | null; cls?: string | null; ext?: string} = {}) {
    const r = await q(
        "insert into fork_arcane_environment (connection_id, external_id, name, enabled, last_sync_status, last_sync_error_class) values ($1,$2,'old-local',$3,$4,$5) returning id",
        [conn, o.ext ?? "old", o.enabled ?? false, o.status === undefined ? "error" : o.status, o.cls === undefined ? "not_found" : o.cls]);
    return r.rows[0].id as string;
}

beforeAll(async () => {
    w = await freshForkDb();
    org = await seedOrg(w.pool, "solo");
    other = await seedOrg(w.pool, "foreign");
    kekDir = path.join(await mkdtemp(path.join(os.tmpdir(), "w29-kek-")), "fork-kek");
});
afterAll(async () => { await w.drop(); });
beforeEach(async () => {
    resetRateLimits();
    auditBase = Number((await q("select coalesce(max(seq), 0) m from fork_audit_event")).rows[0].m);
    await q("delete from fork_recovery_point");
    await q("delete from fork_stack");
    await q("delete from fork_arcane_connection");
    await q("delete from fork_lock");
    fake = await startFakeArcane({lists: {"0": lists()}});
    conn = (await insertConnectionWithSecret(w.db, {organizationId: org, name: "arcane", baseUrl: fake.url, apiKey: fake.state.validKey}, kekDir)).id;
    await q("insert into fork_arcane_environment (connection_id, external_id, name, enabled, last_sync_status) values ($1,'0','local',true,'ok')", [conn]);
});
afterEach(async () => { await fake.close(); });

describe("only verifiable orphans are removed (everything else: reason code, nothing mutated)", () => {
    it("removes a disabled environment that the last sync marked error/not_found, and audits it with codes and counts only", async () => {
        const id = await seedOrphan();
        const r = okOut(await removeOrphanEnvironment(deps(admin()), {environmentId: id}));
        expect(r.removed).toEqual({environmentId: id, detachedStacks: 0});
        expect(await envId("old")).toBeUndefined();
        expect(await envId("0")).toBeDefined(); // the live row is untouched
        const [a, ...rest] = await audits();
        expect(rest).toEqual([]);
        expect(a).toMatchObject({actor_user_id: USER, result: "success", organization_id: org, d: {externalId: "old", detachedStacks: 0, hadAgent: false, hostRole: "production"}});
        expect(JSON.stringify(a.d)).not.toContain("old-local"); // no Arcane-supplied name in the audit
    });
    it.each([
        ["enabled + gone", {enabled: true}],
        ["never synced", {status: null, cls: null}],
        ["last sync ok", {status: "ok", cls: null}],
        ["last sync ok with a stale not_found class", {status: "ok", cls: "not_found"}],
        ["last sync partial", {status: "partial", cls: "partial"}],
        ["failed for another reason", {status: "error", cls: "unreachable"}],
    ])("refuses %s with not_orphaned", async (_label, o) => {
        const id = await seedOrphan(o);
        const r = await removeOrphanEnvironment(deps(admin()), {environmentId: id});
        expect(code(r)).toBe("not_orphaned");
        expect(await envCount()).toBe(2);
        expect((await audits()).map((a) => [a.result, a.d.reason])).toEqual([["denied", "not-orphaned"]]);
    });
    it("a repeated call is idempotent: the second one is not_found, nothing else changes", async () => {
        const id = await seedOrphan();
        okOut(await removeOrphanEnvironment(deps(admin()), {environmentId: id}));
        expect(code(await removeOrphanEnvironment(deps(admin()), {environmentId: id}))).toBe("not_found");
        expect(await envCount()).toBe(1);
    });
    it("refuses while a bound stack has an ACTIVE policy; paused / configured / unprotected stacks are detached", async () => {
        const id = await seedOrphan();
        const s = await seedStack(w.pool, org, id, "guarded");
        await q("update fork_stack set protection_state='active' where id=$1", [s]);
        expect(code(await removeOrphanEnvironment(deps(admin()), {environmentId: id}))).toBe("protected_stacks");
        expect(await envId("old")).toBe(id);
        expect((await q("select environment_id from fork_stack where id=$1", [s])).rows[0].environment_id).toBe(id);
        await q("update fork_stack set protection_state='paused' where id=$1", [s]);
        expect(okOut(await removeOrphanEnvironment(deps(admin()), {environmentId: id})).removed.detachedStacks).toBe(1);
    });
    it("refuses while a backup run of a bound stack is in flight", async () => {
        const id = await seedOrphan();
        const s = await seedStack(w.pool, org, id, "busy");
        await q("insert into fork_stack_run (stack_id, trigger, state) values ($1,'manual','running')", [s]);
        expect(code(await removeOrphanEnvironment(deps(admin()), {environmentId: id}))).toBe("run_in_progress");
        expect(await envId("old")).toBe(id);
        await q("update fork_stack_run set state='succeeded', finished_at=now() where stack_id=$1", [s]);
        okOut(await removeOrphanEnvironment(deps(admin()), {environmentId: id}));
    });
    it("refuses while a sync of the connection holds the lease", async () => {
        const id = await seedOrphan();
        expect(await acquireLease(w.db, leaseName(conn), "other-replica", 60_000, clock)).toBe(true);
        expect(code(await removeOrphanEnvironment(deps(admin()), {environmentId: id}))).toBe("sync_running");
        expect(await envId("old")).toBe(id);
    });
});

describe("bindings are detached, never deleted: no data loss", () => {
    it("stack, inventory versions and recovery points survive with environment_id NULL (name kept), only the environment row is gone", async () => {
        const id = await seedOrphan();
        const s = await seedStack(w.pool, org, id, "keepme");
        await q("insert into fork_stack_inventory (stack_id, version, content_hash, inventory) values ($1,1,$2,'{}'::jsonb)", [s, createHash("sha256").update("w29-inventory").digest("hex")]);
        const rp = await seedRp(w.pool, s);
        const before = {inv: (await q("select count(*) n from fork_stack_inventory")).rows[0].n, rp: (await q("select count(*) n from fork_recovery_point")).rows[0].n};
        expect(okOut(await removeOrphanEnvironment(deps(admin()), {environmentId: id})).removed.detachedStacks).toBe(1);
        expect((await q("select environment_id, environment_name, display_name from fork_stack where id=$1", [s])).rows[0]).toMatchObject({environment_id: null, environment_name: "env", display_name: "keepme"});
        expect({inv: (await q("select count(*) n from fork_stack_inventory")).rows[0].n, rp: (await q("select count(*) n from fork_recovery_point")).rows[0].n}).toEqual(before);
        expect((await q("select id from fork_recovery_point where id=$1", [rp])).rows).toHaveLength(1);
        expect((await audits())[0].d).toMatchObject({detachedStacks: 1});
    });
});

describe("ACL, lock, rate limit (same pipeline as the other environment actions)", () => {
    it("system admin and superadmin can remove; org owner / admin / member / pending / no membership / no principal are denied and audited, nothing removed", async () => {
        for (const role of ["admin", "superadmin"]) {
            const id = await seedOrphan({ext: `o-${role}`});
            okOut(await removeOrphanEnvironment(deps(P(role, [org, "member"])), {environmentId: id}));
        }
        const id = await seedOrphan();
        const who: [string, ForkPrincipal | null][] = [
            ["org owner", P("user", [org, "owner"])], ["org admin", P("user", [org, "admin"])], ["org member", P("user", [org, "member"])],
            ["pending", P("pending", [org, "member"])], ["no membership", P("user")], ["no principal", null],
        ];
        const before = (await audits()).length;
        for (const [label, p] of who) {
            const r = await removeOrphanEnvironment(deps(p), {environmentId: id});
            expect(r.ok, label).toBe(false);
            expect(["forbidden", "not_found"], label).toContain(code(r));
        }
        expect(await envId("old")).toBe(id);
        expect((await audits()).length - before).toBe(who.length - 1); // the signed-out call has no actor to audit
    });
    it("an id that does not exist (or invalid input) gives the same not_found / invalid_input and removes nothing", async () => {
        expect(code(await removeOrphanEnvironment(deps(admin()), {environmentId: "99999999-9999-4999-8999-999999999999"}))).toBe("not_found");
        expect(code(await removeOrphanEnvironment(deps(admin()), {environmentId: "nope"}))).toBe("invalid_input");
        expect(code(await removeOrphanEnvironment(deps(admin()), {environmentId: (await seedOrphan()), extra: 1}))).toBe("invalid_input");
        expect(await envCount()).toBe(2);
    });
    it("a connection of another organization is not removable (no existence oracle)", async () => {
        const foreignConn = (await q("insert into fork_arcane_connection (organization_id, name, base_url, api_key_enc) values ($1,'f','https://f.lab','{}') returning id", [other])).rows[0].id;
        const fid = (await q("insert into fork_arcane_environment (connection_id, external_id, name, last_sync_status, last_sync_error_class) values ($1,'x','f','error','not_found') returning id", [foreignConn])).rows[0].id;
        const r = await removeOrphanEnvironment(deps(P("user", [org, "owner"])), {environmentId: fid});
        expect(["forbidden", "not_found"]).toContain(code(r));
        expect(await envCount()).toBe(2);
    });
    it("D21 lock refuses and audits; nothing removed", async () => {
        const id = await seedOrphan();
        const r = await removeOrphanEnvironment(deps(admin(), {assertConfigAllowed: async () => { throw new ForkLockedError("off"); }}), {environmentId: id});
        expect(code(r)).toBe("locked");
        expect(await envId("old")).toBe(id);
        expect((await audits())[0]).toMatchObject({result: "denied"});
    });
    it("rate limit: the call after the limit is refused with retryAfterSeconds and audited", async () => {
        const id = await seedOrphan({enabled: true}); // refused as not_orphaned, but each call counts
        for (let i = 0; i < ENV_REMOVE_RATE_LIMIT.limit; i++) expect(code(await removeOrphanEnvironment(deps(admin()), {environmentId: id}))).toBe("not_orphaned");
        const r = await removeOrphanEnvironment(deps(admin()), {environmentId: id});
        expect(r).toMatchObject({ok: false, code: "rate_limited"});
        expect((r as {retryAfterSeconds?: number}).retryAfterSeconds).toBeGreaterThan(0);
        expect((await audits()).at(-1)).toMatchObject({result: "denied", d: {reason: "rate-limited"}});
    });
});

describe("state transition: the next sync is no longer partial because of the orphan", () => {
    it("W29a re-enroll: sync is partial (gone:1) with the old row, removing it makes the next sync ok/healthy with gone:0 and keeps the stack", async () => {
        ran(await syncConnection(syncDeps(), conn, "manual"));
        const oldId = (await envId("0"))!;
        fake.state.environments = [{id: "n1", name: "local", status: "online", apiUrl: "http://x.invalid"}]; // re-enrolled: new Arcane environment id
        fake.state.grants = [{permission: "environments:list", environmentId: null}, ...MIN_PERMS("n1")];
        fake.state.lists["n1"] = lists();
        expect(ran(await syncConnection(syncDeps(), conn, "manual"))).toMatchObject({status: "partial", reconcile: {gone: 1, added: 1}});
        await q("update fork_arcane_environment set enabled=true where external_id='n1'");
        expect(ran(await syncConnection(syncDeps(), conn, "manual")).status).toBe("partial"); // old row still enabled+gone
        // not removable yet (enabled); the owner disables it; disabling alone does not clear `partial` (reconcile lists every row)
        expect(code(await removeOrphanEnvironment(deps(admin()), {environmentId: oldId}))).toBe("not_orphaned");
        await q("update fork_arcane_environment set enabled=false where id=$1", [oldId]);
        expect(ran(await syncConnection(syncDeps(), conn, "manual"))).toMatchObject({status: "partial", reconcile: {gone: 1, added: 0}});
        // remove it
        const staleStack = (await q("select id from fork_stack where environment_id=$1", [oldId])).rows;
        expect(okOut(await removeOrphanEnvironment(deps(admin()), {environmentId: oldId})).removed.detachedStacks).toBe(staleStack.length);
        expect(await envId("0")).toBeUndefined();
        const run = ran(await syncConnection(syncDeps(), conn, "manual"));
        expect(run).toMatchObject({status: "ok", connectionError: null, reconcile: {gone: 0, added: 0}});
        expect((await q("select health_status, last_error_class from fork_arcane_connection where id=$1", [conn])).rows[0]).toMatchObject({health_status: "healthy", last_error_class: null});
        // the detached stack is still there, bound to nothing
        expect((await q("select count(*) n from fork_stack where environment_id is null")).rows[0].n).toBe(String(staleStack.length));
    });
});
