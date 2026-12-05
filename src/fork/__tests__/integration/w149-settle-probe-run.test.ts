import {rmSync} from "node:fs";
import {eq} from "drizzle-orm";
import type {Pool} from "pg";
import {afterAll, beforeAll, beforeEach, describe, expect, it} from "vitest";
import {loadTaskKey} from "@/fork/agent-channel/admin";
import {decryptPayload} from "@/fork/agent-channel/payload";
import {CAPABILITY_MAX_AGE_MS} from "@/fork/agent-channel/vocab";
import {forkRestoreRun} from "@/fork/db/schema/restore-run";
import type {RestoreRunDeps} from "@/fork/restore-run/deps";
import {journalOfRun, toRestoreRunView} from "@/fork/restore-run/view";
import type {StepRecord} from "@/fork/runs/engine";
import {freshForkDb, seedOrg, type W04Db} from "@/fork/__tests__/w04-helpers";
import {testKeypair} from "@/fork/__tests__/w14-fixtures";
import {harness, CAPS, type Harness, type Reply} from "@/fork/__tests__/w18a-world";
import {adminUser, deps as chDeps, newKek, seedW17World, type W17} from "@/fork/__tests__/w17-world";

let t: W04Db; let pool: Pool; let kek: string; let org: string; let admin: string; let h: Harness;
const key = testKeypair();
const SETTLE = "restore.settle-probe.v1";
const SC = [...CAPS, SETTLE];

beforeAll(async () => { t = await freshForkDb(); pool = t.pool; kek = newKek(); org = await seedOrg(pool); admin = await adminUser(pool); });
afterAll(async () => { await t?.drop(); rmSync(kek, {recursive: true, force: true}); });
beforeEach(() => { h = harness(t, kek, key, org); h.reset(); });

const world = (caps: string[] = SC) => seedW17World(t, kek, key, admin, {org, caps, hostRole: "test"});
const names = (steps: StepRecord[]) => steps.map((s) => `${s.name}:${s.status}`);
const svc = (o: Record<string, unknown> = {}) => ({service: "web", replica: 1, state: "running", health: "healthy", restart_count: 0, exit_code: null, ...o});
const probeResult = (o: Record<string, unknown> = {}) => ({project: "app", settle_seconds: 30, services: [svc(), svc({service: "db", health: "none"})], missing: [], ignored: 0, truncated: false, all_up: true, ...o});
const settle = (result: Record<string, unknown> | undefined, over: Partial<Reply> = {}): Record<string, Reply> => ({restore_settle_probe: {...(result ? {result} : {}), ...over}});

/** tick → fake agent → tick … until terminal. `capsFor(prev)` = the capabilities the agent reports with each poll (prev = type of the task it answered last). */
async function drive(d: RestoreRunDeps, w: W17, runId: string, script: Record<string, Reply | undefined>, capsFor: (prev: string | null) => string[] = () => SC, max = 40) {
    let prev: string | null = null;
    for (let i = 0; i < max; i++) {
        await h.tick(d, runId);
        const r = await h.run(runId);
        if (!["running", "awaiting_approval"].includes(r.state)) return r;
        const a = await h.agentStep(w, script, {caps: capsFor(prev)});
        prev = a?.type ?? prev;
    }
    return h.run(runId);
}
async function started(w: W17, o: {approve?: boolean} = {}) {
    const d = h.deps(w, await h.user("admin"));
    const c = await h.plan(w, o);
    const s = await h.start(d, c);
    if (!s.ok) throw new Error(`start refused: ${s.code}`);
    return {d, runId: s.runId};
}
const viewOf = async (runId: string) => {
    const [row] = await t.db.select().from(forkRestoreRun).where(eq(forkRestoreRun.id, runId));
    return toRestoreRunView(row!, await journalOfRun(t.db, runId), {awaiting: null, overrides: {applicable: false, missingRequired: 0, frozen: false}, targetProject: "app"});
};
const settleTasks = (agent: string) => h.q("select id, status, requires, envelope_text from fork_agent_task where agent_id=$1 and type='restore_settle_probe' order by seq", [agent]);
const BASE = ["verify_manifest:done", "probe:done", "stage:done", "apply:done", "render:done", "restore_db:done", "compose_up:done", "check_services:done"];

describe("#149 settle probe: the run with a capable agent", () => {
    it("the queued probe: exact signed requires, targeted at the agent; payload = header + settle_seconds 30 + the render's service names, no path, id or command key", async () => {
        const w = await world();
        const {d, runId} = await started(w);
        for (let i = 0; i < 40; i++) {
            await h.tick(d, runId);
            const open = await settleTasks(w.agent);
            if (open.length > 0) break;
            await h.agentStep(w, {}, {caps: SC});
        }
        const [row] = await settleTasks(w.agent);
        expect(row.requires).toEqual(["restore.target.v1", "compose.render.v1", "restore.settle-probe.v1"]);
        expect(JSON.parse(row.envelope_text)).toMatchObject({type: "restore_settle_probe", target_agent_id: w.agent, requires: expect.arrayContaining(["restore.settle-probe.v1"])});
        const [task] = await h.q("select payload_enc from fork_agent_task where id=$1", [row.id]);
        const e = await h.enr(w.agent);
        const p = JSON.parse(decryptPayload(await loadTaskKey(chDeps(t, kek, key, admin), e), {taskId: row.id, agentId: w.agent, type: "restore_settle_probe"}, task.payload_enc).toString());
        expect(p).toMatchObject({v: 1, restore_id: runId, project: "app", settle_seconds: 30, expected_services: ["web", "db"]});
        expect(Object.keys(p).sort()).toEqual(["approvals", "expected_services", "host_role", "mode", "plan_hash", "plan_id", "project", "purpose", "restore_id", "rp_id", "settle_seconds", "stack_id", "v", "workspace"]);
        // finish the run
        const r = await drive(d, w, runId, settle(probeResult()));
        expect(r).toMatchObject({state: "succeeded", verification: "verified_by_probe"});
    });

    it("end to end happy path", async () => {
        const w = await world();
        const {d, runId} = await started(w);
        const r = await drive(d, w, runId, settle(probeResult()));
        expect(r).toMatchObject({state: "succeeded", verification: "verified_by_probe", reason: null, failed_step: null});
        expect(names(r.steps)).toEqual([...BASE, "settle_probe:done"]);
        expect((await h.journal(runId)).map((x) => x.step)).toEqual(["probe", "stage", "apply", "render", "restore_db", "compose_up", "settle_probe"]);
        expect(await settleTasks(w.agent)).toHaveLength(1);
        const v = await viewOf(runId);
        expect(v.verification).toBe("verified_by_probe");
        expect(v.settleProbe).toMatchObject({status: "confirmed", settleSeconds: 30, hasResult: true, missing: [], ignored: 0, truncated: false});
        expect((await h.q("select redacted_details from fork_audit_event where action='fork.restore_run.finish' and resource_id=$1", [runId]))[0].redacted_details).toMatchObject({verification: "verified_by_probe"});
    });

    it("every non-all-up result keeps verification `started` and the run succeeded; the findings are in the view", async () => {
        const cases: [string, Record<string, unknown>][] = [
            ["unhealthy", probeResult({all_up: false, services: [svc({health: "unhealthy"}), svc({service: "db", health: "none"})]})],
            ["starting", probeResult({all_up: false, services: [svc({health: "starting"}), svc({service: "db", health: "none"})]})],
            ["exited", probeResult({all_up: false, services: [svc(), svc({service: "db", state: "exited", exit_code: 1, health: "none"})]})],
            ["restarting", probeResult({all_up: false, services: [svc({state: "restarting", restart_count: 4}), svc({service: "db", health: "none"})]})],
            ["missing", probeResult({all_up: false, services: [svc()], missing: ["db"]})],
            ["ignored", probeResult({all_up: false, ignored: 2})],
            ["truncated", probeResult({all_up: false, truncated: true})],
            ["agent says all_up but a container is exited", probeResult({all_up: true, services: [svc(), svc({service: "db", state: "exited", exit_code: 1, health: "none"})]})],
            ["all_up for another project", probeResult({project: "other"})],
            ["expected service absent though all_up", probeResult({services: [svc()]})],
        ];
        for (const [name, result] of cases) {
            const w = await world();
            const {d, runId} = await started(w);
            const r = await drive(d, w, runId, settle(result));
            expect(r, name).toMatchObject({state: "succeeded", verification: "started", reason: null});
            expect(names(r.steps), name).toEqual([...BASE, "settle_probe:done"]);
            const v = await viewOf(runId);
            expect(v.settleProbe, name).toMatchObject({status: "not_confirmed", hasResult: true});
        }
    });

    it("the probe task failing in any way never fails the run: restore_failed / not_in_project / docker_unavailable / deadline_exceeded / rejected ⇒ succeeded + started + 'could not run'", async () => {
        const failures: [string, Reply][] = [
            ["restore_failed", {status: "failed", reason: "restore_failed"}],
            ["not_in_project", {status: "failed", reason: "not_in_project", result: {detail: "no_containers"}}],
            ["docker_unavailable", {status: "failed", reason: "docker_unavailable"}],
            ["deadline_exceeded", {status: "failed", reason: "deadline_exceeded"}],
            ["payload_invalid (rejected)", {status: "rejected", reason: "payload_invalid"}],
            ["malformed result", {result: {surprise: true}}],
            ["empty result", {result: {}}],
        ];
        for (const [name, reply] of failures) {
            const w = await world();
            const {d, runId} = await started(w);
            const r = await drive(d, w, runId, {restore_settle_probe: reply});
            expect(r, name).toMatchObject({state: "succeeded", verification: "started", reason: null, failed_step: null});
            expect(names(r.steps).at(-1), name).toBe("settle_probe:done");
            const v = await viewOf(runId);
            expect(v.settleProbe, name).toMatchObject({status: "not_confirmed", hasResult: false});
            if (reply.status === "failed" || reply.status === "rejected") expect(v.settleProbe?.reason, name).toBe(reply.reason);
            expect((await h.q("select kind from fork_notification_outbox where dedupe_key=$1", [`restore:${runId}:succeeded`]))[0], name).toMatchObject({kind: "restore.finished"});
        }
    });

    it("a 64-service result is stored uncut (redaction keeps only 50 array items)", async () => {
        const w = await world();
        const {d, runId} = await started(w);
        const many = Array.from({length: 64}, (_, i) => svc({service: `s${String(i).padStart(2, "0")}`}));
        const r = await drive(d, w, runId, settle(probeResult({services: many, all_up: false, truncated: true})));
        expect(r).toMatchObject({state: "succeeded", verification: "started"});
        const [row] = await h.q("select result from fork_agent_task where agent_id=$1 and type='restore_settle_probe'", [w.agent]);
        expect(row.result.services).toHaveLength(64);
        expect((await viewOf(runId)).settleProbe?.services).toHaveLength(64);
    });

    it("a NON-probe result of any other task type keeps today's redaction (the exemption is per type)", async () => {
        const w = await world();
        const {d, runId} = await started(w);
        const r = await drive(d, w, runId, {compose_up: {result: {project: "app", services: [{service: "web", state: "running"}, {service: "db", state: "running"}], token: "SECRET-CANARY"}}, ...settle(probeResult())});
        expect(r.state).toBe("succeeded");
        const [row] = await h.q("select result from fork_agent_task where agent_id=$1 and type='compose_up'", [w.agent]);
        expect(JSON.stringify(row.result)).not.toContain("SECRET-CANARY");
    });

    it("the capability disappears after the run started (agent replaced / downgraded): the enqueue is refused, the run still succeeds as `started`", async () => {
        const w = await world();
        const {d, runId} = await started(w);
        const r = await drive(d, w, runId, settle(probeResult()), (prev) => (prev === "compose_up" || prev === "restore_db" ? CAPS : SC));
        expect(r).toMatchObject({state: "succeeded", verification: "started", reason: null});
        expect(names(r.steps)).toEqual([...BASE, "settle_probe:done"]);
        expect(await settleTasks(w.agent)).toHaveLength(0);
        expect((await viewOf(runId)).settleProbe).toMatchObject({status: "not_confirmed", hasResult: false});
    });

    it("the deadline passes while the probe is the open step: succeeded / started (the restore did succeed), not run_timeout", async () => {
        const w = await world();
        const {d, runId} = await started(w);
        for (let i = 0; i < 40; i++) {
            await h.tick(d, runId);
            if ((await settleTasks(w.agent)).length > 0) break;
            await h.agentStep(w, {}, {caps: SC});
        }
        expect((await settleTasks(w.agent))[0].status).toBe("queued");
        h.advance(48 * 3600_000); // far beyond the run deadline
        await h.tick(d, runId);
        const r = await h.run(runId);
        expect(r).toMatchObject({state: "succeeded", verification: "started", reason: null, failed_step: null});
        expect(names(r.steps)).toEqual([...BASE, "settle_probe:done"]);
        expect((await settleTasks(w.agent))[0].status).toBe("cancelled"); // the never-started probe was cancelled
    });

    it("a deadline BEFORE the probe step is still run_timeout / failed (unchanged)", async () => {
        const w = await world();
        const {d, runId} = await started(w);
        await h.tick(d, runId);
        h.advance(48 * 3600_000);
        await h.tick(d, runId);
        expect(await h.run(runId)).toMatchObject({state: "failed", reason: "run_timeout"});
    });
});

describe("#149 settle probe: an agent WITHOUT the capability gets today's run, exactly", () => {
    it("no capability: no settle_probe step, no probe task, verification `started`, step list identical to before", async () => {
        const w = await world(CAPS);
        const {d, runId} = await started(w);
        const [before] = await h.q("select steps from fork_restore_run where id=$1", [runId]);
        expect((before.steps as StepRecord[]).map((s) => s.name)).toEqual(["verify_manifest", "probe", "stage", "apply", "render", "restore_db", "compose_up", "check_services"]);
        const r = await drive(d, w, runId, {}, () => CAPS);
        expect(r).toMatchObject({state: "succeeded", verification: "started"});
        expect(names(r.steps)).toEqual(BASE);
        expect(await settleTasks(w.agent)).toHaveLength(0);
        expect((await viewOf(runId)).settleProbe).toBeNull();
    });

    it("a STALE capability report at run start (stock agent replaced a fork agent): no probe step", async () => {
        const w = await world();
        await pool.query("update fork_agent_enrollment set capabilities_seen_at=$2 where agent_id=$1", [w.agent, new Date(h.now().getTime() - CAPABILITY_MAX_AGE_MS - 60_000)]);
        const {runId} = await started(w);
        const [row] = await h.q("select steps from fork_restore_run where id=$1", [runId]);
        expect((row.steps as StepRecord[]).map((s) => s.name)).not.toContain("settle_probe");
    });

    it("a data-only (selective) plan never gets the step, whatever the agent reports", async () => {
        const w = await world();
        const d = h.deps(w, await h.user("admin"));
        const c = await h.plan(w, {select: ["dir:/srv/app", "volume:app_data"], mode: "selective"});
        const s = await h.start(d, c);
        if (!s.ok) throw new Error(s.code);
        const r = await drive(d, w, s.runId, {});
        expect(r).toMatchObject({state: "succeeded", verification: "data_only"});
        expect(names(r.steps)).not.toContain("settle_probe:done");
    });
});
