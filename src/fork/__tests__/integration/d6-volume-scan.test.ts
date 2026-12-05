import {randomUUID} from "node:crypto";
import {rmSync} from "node:fs";
import {eq} from "drizzle-orm";
import type {Pool} from "pg";
import {afterAll, beforeAll, beforeEach, describe, expect, it} from "vitest";
import {loadTaskKey} from "@/fork/agent-channel/admin";
import {decryptPayload} from "@/fork/agent-channel/payload";
import {VOLUME_SCAN_CAPABILITY} from "@/fork/agent-channel/vocab";
import {forkAgentEnrollment} from "@/fork/db/schema/agent-channel";
import {resetRateLimits} from "@/fork/net/rate-limit";
import {enqueueRestoreTask} from "@/fork/restore-tasks/enqueue";
import {tickRestoreRun} from "@/fork/restore-run/tick";
import {ScheduleSchema} from "@/fork/schedule/schedule";
import {testRestoreSchedulerTick} from "@/fork/test-restore/scheduler";
import {setTestRestoreSchedule} from "@/fork/test-restore/service";
import type {ForkPrincipal} from "@/fork/acl";
import {freshForkDb, seedOrg, type W04Db} from "@/fork/__tests__/w04-helpers";
import {testKeypair} from "@/fork/__tests__/w14-fixtures";
import {harness, CAPS, type Harness, type Reply} from "@/fork/__tests__/w18a-world";
import {adminUser, deps as chDeps, newKek, seedW17World, type W17} from "@/fork/__tests__/w17-world";

/**
 * D6 (#164) against a real database (written, needs the coordinator's throwaway Postgres): `restore_verify.volumes` is signed only for an agent that reports
 * `test-restore.volume-scan.v1`; the result's `volume_scan` is stored as a bounded summary; a `sqlite_volume` failure keeps its (sanitised) path. The fake agent is
 * the harness of the W18a lane: its default `restore_verify` reply is the pre-D6 one.
 */
let t: W04Db; let pool: Pool; let kek: string; let org: string; let admin: string; let h: Harness;
const key = testKeypair();
const WITH_SCAN = [...CAPS, VOLUME_SCAN_CAPABILITY];

beforeAll(async () => { t = await freshForkDb(); pool = t.pool; kek = newKek(); org = await seedOrg(pool); admin = await adminUser(pool); });
afterAll(async () => { await t?.drop(); rmSync(kek, {recursive: true, force: true}); });
beforeEach(() => { h = harness(t, kek, key, org); h.reset(); resetRateLimits(); });

const world = (caps: string[]) => seedW17World(t, kek, key, admin, {org, caps, hostRole: "test"});
const HOURLY = (now: Date) => ScheduleSchema.parse({preset: "hourly", timezone: "UTC", minute: (now.getUTCMinutes() + 59) % 60, hour: 0, weekday: 0, monthday: 1});
/** a scheduled test restore, started exactly like the wtr lane does (real schedule service + scheduler tick); returns the run */
async function startRun(w: W17) {
    await pool.query("delete from fork_test_restore_schedule");
    await pool.query("update fork_stack set contains_personal_data=false where id=$1", [w.stack]);
    const base = await h.user("sys");
    const op: ForkPrincipal = {...base, memberships: [{organizationId: org, role: "owner"}]};
    h.principals.set(op.userId, op);
    const r = await setTestRestoreSchedule(h.deps(w, op), {stackId: w.stack, enabled: true, schedule: HOURLY(h.now()), targetAgentId: w.agent, restoreRoot: "/srv/restore", staleAfterDays: 14});
    if (!r.ok) throw new Error(`schedule: ${r.code}`);
    await pool.query("update fork_test_restore_schedule set enabled_at = $2 where stack_id=$1", [w.stack, new Date(h.now().getTime() - 2 * 3_600_000)]);
    const d = h.deps(w, null);
    expect(await testRestoreSchedulerTick(d)).toMatchObject({started: 1});
    const [row] = await h.q("select id from fork_restore_run where stack_id=$1", [w.stack]);
    return {d, runId: row.id as string};
}
async function settle(d: ReturnType<Harness["deps"]>, w: W17, runId: string, script: Record<string, Reply | undefined>, caps: string[]) {
    for (let i = 0; i < 40; i++) {
        await tickRestoreRun(d, runId);
        const r = await h.run(runId);
        if (!["running", "awaiting_approval"].includes(r.state)) return r;
        await h.agentStep(w, script, {caps});
    }
    return h.run(runId);
}
/** the audit rows live as long as the file's database: scope them to ONE run (restoreId = the run id) */
const enqueueAudits = (runId: string) => h.q("select redacted_details d from fork_audit_event where action='fork.restore_task.enqueue' and redacted_details->>'type'='restore_verify' and redacted_details->>'restoreId'=$1 order by seq", [runId]);
const scanEntry = (index: number, over: Record<string, unknown> = {}) => ({index, status: "ok", sqlite_files: 1, checked: 1, skipped_count: 0, skipped: [], symlinks_ignored: 0, ...over});

describe("D6 volume scan, orchestrated test restore", () => {
    it("agent WITH the capability: volumes are sent, volume_scan is stored as a bounded summary, run succeeds", async () => {
        const w = await world(WITH_SCAN);
        const {d, runId} = await startRun(w);
        const r = await settle(d, w, runId, {restore_verify: {result: {checks: [{index: 1, engine: "postgresql", status: "ok", files: 1}], volume_scan: [scanEntry(2)], seconds: 1}}}, WITH_SCAN);
        expect(r).toMatchObject({state: "succeeded", verification: "data_verified"});
        expect(r.integrity).toEqual({checked: 1, failed: 0, not_supported: 0, volumes: {archives: 1, files_ok: 1, no_sqlite: 0, skipped_count: 0, skipped: []}});
        expect((await enqueueAudits(runId)).map((x) => x.d.volumes)).toEqual([1]); // a count, never an index or a path
        expect(JSON.stringify(await enqueueAudits(runId))).not.toContain("/srv/restore");
    });

    it("agent WITHOUT the capability: no volumes key is signed, the run still succeeds, the panel data says the scan was not available", async () => {
        const w = await world(CAPS);
        const {d, runId} = await startRun(w);
        const r = await settle(d, w, runId, {}, CAPS);
        expect(r).toMatchObject({state: "succeeded", verification: "data_verified"});
        expect(r.integrity).toEqual({checked: 1, failed: 0, not_supported: 0, volumes_unavailable: 1});
        expect((await enqueueAudits(runId)).every((x) => x.d.volumes === undefined)).toBe(true);
    });

    it("agent with the capability answers WITHOUT volume_scan although asked: the step fails closed", async () => {
        const w = await world(WITH_SCAN);
        const {d, runId} = await startRun(w);
        const r = await settle(d, w, runId, {}, WITH_SCAN); // default reply = the pre-D6 shape
        expect(r).toMatchObject({state: "failed", reason: "integrity_failed", failed_step: "integrity"});
    });

    it("sqlite_volume failure: the run fails with integrity_failed and keeps a bounded, sanitised path", async () => {
        const w = await world(WITH_SCAN);
        const {d, runId} = await startRun(w);
        const path = `data/kuma‮.db${"x".repeat(300)}`;
        const r = await settle(d, w, runId, {restore_verify: {status: "failed", reason: "integrity_failed", result: {detail: "sqlite_volume", artifact: 2, path, reason: "integrity_check_failed"}}}, WITH_SCAN);
        expect(r).toMatchObject({state: "failed", reason: "integrity_failed", failed_step: "integrity"});
        const f = (r.integrity as {failed: number; volume_failure: {path: string}});
        expect(f.failed).toBe(1);
        expect([...f.volume_failure.path].length).toBeLessThanOrEqual(100);
        expect(f.volume_failure.path.startsWith("data/kuma?.db")).toBe(true);
    });

    it("a stored summary always fits the column constraint (octet_length ≤ 1024) even for hostile skipped paths", async () => {
        const w = await world(WITH_SCAN);
        const {d, runId} = await startRun(w);
        // 16 × 100 four-byte characters stays under the channel's 8 KiB result cap (a bigger result is stored as {truncated:true} and fails closed: known limit) and still forces the 1000-byte trim
        const many = (n: number) => scanEntry(n, {status: "skipped", sqlite_files: 16, checked: 0, skipped_count: 16, skipped: Array.from({length: 16}, () => ({path: "😀".repeat(100), reason: "too_many_files"}))});
        const r = await settle(d, w, runId, {restore_verify: {result: {checks: [{index: 1, engine: "postgresql", status: "ok", files: 1}], volume_scan: [many(2)], seconds: 1}}}, WITH_SCAN);
        expect(r.state).toBe("succeeded");
        const [row] = await h.q("select octet_length(integrity::text) n from fork_restore_run where id=$1", [runId]);
        expect(row.n).toBeLessThanOrEqual(1024);
        expect((r.integrity as {volumes: {skipped_count: number; skipped: unknown[]}}).volumes).toMatchObject({skipped_count: 16});
        expect((r.integrity as {volumes: {skipped: unknown[]}}).volumes.skipped.length).toBeLessThan(5); // trimmed to fit
    });
});

/** an org admin, like the other enqueue lanes (resource-scoped `restore.execute`) */
const asAdmin = () => ({...chDeps(t, kek, key, admin, {role: "user", memberships: [[org, "admin"]], now: h.now}), artifactUrl: async (id: string) => `https://lab.invalid/${id}`});

/** the "sqlite only inside the volume archive" shape: the seeded stack WITHOUT its database artifact (a test restore always restores everything the RP holds) */
async function volumeOnly(w: W17) {
    await pool.query("update fork_stack set contains_personal_data=false where id=$1", [w.stack]);
    await pool.query("delete from fork_recovery_point_artifact where rp_id=$1 and source_name='db_db'", [w.rp]);
}

describe("D6 integrity step orchestration (steps.ts)", () => {
    const verifyTasks = async (w: W17) => (await h.tasks(w.agent)).filter((x) => x.type === "restore_verify");

    it("the scan decision is recorded ONCE with the first enqueue and later ticks read it, not the agent's current capabilities", async () => {
        const w = await world(WITH_SCAN);
        const {d, runId} = await startRun(w);
        for (let i = 0; i < 40 && (await h.run(runId)).integrity?.volume_scan_requested !== true; i++) { await tickRestoreRun(d, runId); if ((await h.run(runId)).integrity?.volume_scan_requested !== true) await h.agentStep(w, {}, {caps: WITH_SCAN}); }
        expect((await h.run(runId)).integrity).toEqual({volume_scan_requested: true}); // written in the enqueue transaction, before any answer
        expect(await verifyTasks(w)).toHaveLength(1);
        // the agent answers, THEN stops reporting the capability (replaced by an older build): the check still expects the scan the task asked for
        await h.agentStep(w, {restore_verify: {result: {checks: [{index: 1, engine: "postgresql", status: "ok", files: 1}], volume_scan: [scanEntry(2)], seconds: 1}}}, {caps: WITH_SCAN});
        await pool.query("update fork_agent_enrollment set capabilities=$2 where agent_id=$1", [w.agent, CAPS]);
        const r = await settle(d, w, runId, {}, CAPS);
        expect(r.state).toBe("succeeded");
        expect(r.integrity).toMatchObject({checked: 1, failed: 0, volumes: {archives: 1, files_ok: 1}});
        expect(await verifyTasks(w)).toHaveLength(1); // never a second task
    });

    it("a plan whose only data is a volume archive, on an agent without the capability: no restore_verify task at all, the run says the scan was not available", async () => {
        const w = await world(CAPS);
        await volumeOnly(w);
        const base = await h.user("sys");
        const op: ForkPrincipal = {...base, memberships: [{organizationId: org, role: "owner"}]};
        h.principals.set(op.userId, op);
        const d = h.deps(w, op);
        const c = await h.plan(w, {mode: "new_stack", purpose: "test_restore", approve: false});
        const s = await h.start(d, c);
        expect(s).toMatchObject({ok: true});
        const runId = (s as {runId: string}).runId;
        const r = await settle(d, w, runId, {}, CAPS);
        expect(r).toMatchObject({state: "succeeded", verification: "data_verified"});
        expect(r.integrity).toEqual({checked: 0, failed: 0, not_supported: 0, volumes_unavailable: 1});
        expect(await verifyTasks(w)).toHaveLength(0);
        expect((r.steps as {name: string; status: string}[]).map((x) => `${x.name}:${x.status}`)).toContain("integrity:done");
    });

    it("the same volume-only plan on a capable agent sends the scan and needs no database check", async () => {
        const w = await world(WITH_SCAN);
        await volumeOnly(w);
        const base = await h.user("sys");
        const op: ForkPrincipal = {...base, memberships: [{organizationId: org, role: "owner"}]};
        h.principals.set(op.userId, op);
        const d = h.deps(w, op);
        const c = await h.plan(w, {mode: "new_stack", purpose: "test_restore", approve: false});
        const runId = ((await h.start(d, c)) as {runId: string}).runId;
        const r = await settle(d, w, runId, {restore_verify: {result: {checks: [], volume_scan: [scanEntry(2, {status: "no_sqlite", sqlite_files: 0, checked: 0, note: "no_sqlite_found"})], seconds: 1}}}, WITH_SCAN);
        expect(r.state).toBe("succeeded");
        expect(r.integrity).toEqual({checked: 0, failed: 0, not_supported: 0, volumes: {archives: 1, files_ok: 0, no_sqlite: 1, skipped_count: 0, skipped: []}});
        expect(await verifyTasks(w)).toHaveLength(1);
    });
});

describe("D6 enqueueRestoreTask gate", () => {
    it("volumeScan on an agent that lacks the capability is refused as capability_missing and nothing is signed", async () => {
        const w = await world(CAPS);
        await pool.query("update fork_stack set contains_personal_data=false where id=$1", [w.stack]);
        const c = await h.plan(w, {mode: "new_stack", purpose: "test_restore", approve: false});
        const d = asAdmin();
        const before = (await h.tasks(w.agent)).length;
        const input = {type: "restore_verify", planId: c.planId, planHash: c.planHash, restoreId: randomUUID(), manifest: {json: w.manifestJson, sigB64: w.manifestSig}};
        expect(await enqueueRestoreTask(d, {...input, volumeScan: true})).toEqual({ok: false, code: "capability_missing"});
        expect((await h.tasks(w.agent)).length).toBe(before);
    });

    it("volumeScan on a capable agent signs `volumes` (the volume archive's manifest index) next to the checks; without volumeScan the key is absent", async () => {
        const w = await world(WITH_SCAN);
        await pool.query("update fork_stack set contains_personal_data=false where id=$1", [w.stack]);
        const c = await h.plan(w, {mode: "new_stack", purpose: "test_restore", approve: false});
        const d = asAdmin();
        const enr = (await t.db.select().from(forkAgentEnrollment).where(eq(forkAgentEnrollment.agentId, w.agent)))[0]!;
        const payloadOf = async (taskId: string) => JSON.parse(decryptPayload(await loadTaskKey(d, enr), {taskId, agentId: w.agent, type: "restore_verify"}, (await h.q("select payload_enc from fork_agent_task where id=$1", [taskId]))[0].payload_enc).toString());
        const base = {type: "restore_verify", planId: c.planId, planHash: c.planHash, manifest: {json: w.manifestJson, sigB64: w.manifestSig}};
        const a = await enqueueRestoreTask(d, {...base, restoreId: randomUUID(), volumeScan: true});
        expect(a).toMatchObject({ok: true});
        if (a.ok) { const p = await payloadOf(a.taskId); expect(p.volumes).toHaveLength(1); expect(p.checks).toHaveLength(1); }
        const b = await enqueueRestoreTask(d, {...base, restoreId: randomUUID()});
        expect(b).toMatchObject({ok: true});
        if (b.ok) expect("volumes" in (await payloadOf(b.taskId))).toBe(false);
    });
});
