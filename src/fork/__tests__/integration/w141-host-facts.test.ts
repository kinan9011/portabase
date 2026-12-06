import {rmSync} from "node:fs";
import {randomUUID} from "node:crypto";
import type {Pool} from "pg";
import {afterAll, beforeAll, beforeEach, describe, expect, it} from "vitest";
import {loadTaskKey} from "@/fork/agent-channel/admin";
import {decryptPayload} from "@/fork/agent-channel/payload";
import {CAPABILITY_MAX_AGE_MS} from "@/fork/agent-channel/vocab";
import {forkRestorePlan} from "@/fork/db/schema/restore";
import {RestorePlanV1} from "@/fork/restore/schema";
import {checkPlanFresh} from "@/fork/restore/service";
import {checkHostFacts} from "@/fork/restore-tasks/enqueue";
import {cleanInventory} from "@/fork/__tests__/w09-fixtures";
import {freshForkDb, seedOrg, type W04Db} from "@/fork/__tests__/w04-helpers";
import {testKeypair} from "@/fork/__tests__/w14-fixtures";
import {harness, CAPS, type Harness, type Reply} from "@/fork/__tests__/w18a-world";
import {adminUser, deps as chDeps, newKek, seedW17World, type W17} from "@/fork/__tests__/w17-world";
import {eq} from "drizzle-orm";

/**
 * #141 (D10) dashboard half against a real Postgres: the wizard check (`checkHostFacts`) queues a signed, targeted `restore_host_facts` task only for a capable agent,
 * the fake agent answers through the REAL `submitResult`, and the planner fills `target.facts` from the newest usable answer of the agent's current enrolment,
 * pins it in the plan and keeps the plan fresh on that exact answer. No real agent runs here.
 */
let t: W04Db; let pool: Pool; let kek: string; let org: string; let admin: string; let h: Harness;
const key = testKeypair();
const HF = "restore.host-facts.v1";
const HC = [...CAPS, HF];
const NGINX = cleanInventory().services[0].image.ref;

beforeAll(async () => { t = await freshForkDb(); pool = t.pool; kek = newKek(); org = await seedOrg(pool); admin = await adminUser(pool); });
afterAll(async () => { await t?.drop(); rmSync(kek, {recursive: true, force: true}); });
beforeEach(() => { h = harness(t, kek, key, org); h.reset(); });

/** the default inventory + three more services: one valid reference, two the agent's grammar refuses (they are never asked) */
const inventory = (withBad = true) => {
    const inv = cleanInventory({stack: {compose_project: "app", display_name: "app", compose_read: "arcane_compose", working_dir_hint: "/srv/app", config_files_hint: ["/srv/app/compose.yml"]}});
    const s0 = inv.services[0];
    inv.services.push({...s0, name: "db", image: {ref: "postgres:16", pinned: false, built_locally: false}, mounts: [], ports: []});
    if (withBad) inv.services.push({...s0, name: "bad1", image: {ref: "bad ref", pinned: false, built_locally: false}, mounts: [], ports: []},
        {...s0, name: "bad2", image: {ref: "repo//app:1", pinned: false, built_locally: false}, mounts: [], ports: []});
    return inv;
};
const world = (caps: string[] = HC, withBad = true) => seedW17World(t, kek, key, admin, {org, caps, hostRole: "test", inventory: inventory(withBad)});
const ASKED = [NGINX, "postgres:16"].sort();
const present = (ref: string, arch = "amd64") => ({ref, state: "present", platforms: [arch]});
const result = (o: Record<string, unknown> = {}) => ({arch: "amd64", free_disk_bytes: 1e12, free_disk_reason: null, images: ASKED.map((r) => present(r)), ...o});
const tasksOf = (agent: string) => h.q("select id, status, requires, envelope_text, created_by, result, finished_at from fork_agent_task where agent_id=$1 and type='restore_host_facts' order by seq", [agent]);

async function check(w: W17, p?: Awaited<ReturnType<Harness["user"]>>, extra: Record<string, unknown> = {}) {
    const u = p ?? await h.user("admin");
    return {u, r: await checkHostFacts(h.deps(w, u) as never, {rpId: w.rp, agentId: w.agent, ...extra})};
}
/** queue the check and let the fake agent answer it */
async function answered(w: W17, reply: Reply) {
    const {u, r} = await check(w);
    if (!r.ok || !r.taskId) throw new Error(`check: ${JSON.stringify(r)}`);
    const a = await h.agentStep(w, {restore_host_facts: reply}, {caps: HC});
    expect(a?.type).toBe("restore_host_facts");
    return {u, taskId: r.taskId};
}
const planOf = async (planId: string) => {
    const [row] = await t.db.select().from(forkRestorePlan).where(eq(forkRestorePlan.id, planId));
    if (!row) throw new Error("plan row");
    return {row, plan: RestorePlanV1.parse(row.plan)};
};
const pre = (plan: RestorePlanV1, code: string) => plan.preconditions.find((x) => x.code === code);

describe("#141 the wizard check: enqueue gating", () => {
    it("capable agent: one signed task with exactly the two requires, targeted at the agent; payload = only the references the agent accepts, sorted", async () => {
        const w = await world();
        const {u, r} = await check(w);
        expect(r).toMatchObject({ok: true, done: false});
        const [row] = await tasksOf(w.agent);
        expect(row.requires).toEqual(["restore.target.v1", "restore.host-facts.v1"]);
        expect(row.created_by).toBe(u.userId);
        expect(JSON.parse(row.envelope_text)).toMatchObject({type: "restore_host_facts", target_agent_id: w.agent});
        const [task] = await h.q("select payload_enc from fork_agent_task where id=$1", [row.id]);
        const p = JSON.parse(decryptPayload(await loadTaskKey(chDeps(t, kek, key, admin), await h.enr(w.agent)), {taskId: row.id, agentId: w.agent, type: "restore_host_facts"}, task.payload_enc).toString());
        expect(p).toEqual({v: 1, images: ASKED});
        const [audit] = await h.q("select redacted_details as details from fork_audit_event where action='fork.restore_task.enqueue' and resource_id=$1 order by seq desc limit 1", [w.agent]);
        expect(audit.details).toMatchObject({type: "restore_host_facts", images: 2, skipped: 2});
        expect(JSON.stringify(audit.details)).not.toMatch(/postgres|nginx|bad ref/);
    });
    it.each([
        ["capability absent", async (w: W17) => { await pool.query("update fork_agent_enrollment set capabilities=$2 where agent_id=$1", [w.agent, CAPS]); }],
        ["capabilities stale", async (w: W17) => { await pool.query("update fork_agent_enrollment set capabilities_seen_at=$2 where agent_id=$1", [w.agent, new Date(h.now().getTime() - CAPABILITY_MAX_AGE_MS - 60_000)]); }],
        ["channel disabled", async (w: W17) => { await pool.query("update fork_agent_enrollment set enabled=false where agent_id=$1", [w.agent]); }],
        ["revoked", async (w: W17) => { await pool.query("update fork_agent_enrollment set revoked_at=now() where agent_id=$1", [w.agent]); }],
        ["not enrolled", async (w: W17) => { await pool.query("delete from fork_agent_enrollment where agent_id=$1", [w.agent]); }],
    ])("%s: no task, no refusal (plan creation goes on exactly as today)", async (_n, setup) => {
        const w = await world();
        await setup(w);
        const before = (await h.q("select count(*)::int as n from fork_audit_event"))[0].n;
        const {r} = await check(w);
        expect(r).toEqual({ok: true, taskId: null, done: true});
        expect(await tasksOf(w.agent)).toHaveLength(0);
        expect((await h.q("select count(*)::int as n from fork_audit_event"))[0].n).toBe(before);
    });
    it("auth: a member is refused, a missing recovery point / agent and an unknown key are refused; nothing is queued", async () => {
        const w = await world();
        expect((await check(w, await h.user("member"))).r).toEqual({ok: false, code: "forbidden"});
        expect((await checkHostFacts(h.deps(w, await h.user("admin")) as never, {rpId: randomUUID(), agentId: w.agent})).ok).toBe(false);
        expect((await checkHostFacts(h.deps(w, await h.user("admin")) as never, {rpId: w.rp, agentId: randomUUID()})).ok).toBe(false);
        expect((await checkHostFacts(h.deps(w, await h.user("admin")) as never, {rpId: w.rp, agentId: w.agent, extra: 1})).ok).toBe(false);
        expect(await tasksOf(w.agent)).toHaveLength(0);
    });
    it("locked: refused before anything is queued, also for an agent without the capability and for a poll", async () => {
        const w = await world();
        const u = await h.user("admin");
        const locked = (extra: Record<string, unknown> = {}) => checkHostFacts(h.deps(w, u, {configAllowed: async () => false}) as never, {rpId: w.rp, agentId: w.agent, ...extra});
        expect(await locked()).toEqual({ok: false, code: "locked"});
        expect(await tasksOf(w.agent)).toHaveLength(0);
        const {r} = await check(w, u);
        if (!r.ok) throw new Error("check");
        expect(await locked({taskId: r.taskId})).toEqual({ok: false, code: "locked"});
        await pool.query("update fork_agent_enrollment set capabilities=$2 where agent_id=$1", [w.agent, CAPS]);
        expect(await locked()).toEqual({ok: false, code: "locked"});
    });
    it("an agent of ANOTHER organization is never asked: the check answers not_found, the enqueue forbidden", async () => {
        const w = await world();
        const otherOrg = await seedOrg(pool);
        const w2 = await seedW17World(t, kek, key, admin, {org: otherOrg, caps: HC, hostRole: "test", inventory: inventory()});
        const u = await h.user("admin");
        expect(await checkHostFacts(h.deps(w, u) as never, {rpId: w.rp, agentId: w2.agent})).toEqual({ok: false, code: "not_found"});
        const {enqueueRestoreTask} = await import("@/fork/restore-tasks/enqueue");
        expect(await enqueueRestoreTask(h.deps(w, u) as never, {type: "restore_host_facts", agentId: w2.agent, rpId: w.rp})).toEqual({ok: false, code: "forbidden"});
        expect(await tasksOf(w2.agent)).toHaveLength(0);
    });
    it("poll: pending until the agent answered, then done; another user's task is not_found; never any result data", async () => {
        const w = await world();
        const {u, r} = await check(w);
        if (!r.ok) throw new Error("check");
        expect(await checkHostFacts(h.deps(w, u) as never, {rpId: w.rp, agentId: w.agent, taskId: r.taskId})).toEqual({ok: true, taskId: r.taskId, done: false});
        await h.agentStep(w, {restore_host_facts: {result: result()}}, {caps: HC});
        expect(await checkHostFacts(h.deps(w, u) as never, {rpId: w.rp, agentId: w.agent, taskId: r.taskId})).toEqual({ok: true, taskId: r.taskId, done: true});
        expect(await checkHostFacts(h.deps(w, await h.user("admin")) as never, {rpId: w.rp, agentId: w.agent, taskId: r.taskId})).toEqual({ok: false, code: "not_found"});
    });
    it("poll: an unanswered task counts as done once its signed lifetime passed", async () => {
        const w = await world();
        const {u, r} = await check(w);
        if (!r.ok) throw new Error("check");
        h.advance(11 * 60_000); // ENV.FORK_AGENT_TASK_TTL_MINUTES = 10
        expect(await checkHostFacts(h.deps(w, u) as never, {rpId: w.rp, agentId: w.agent, taskId: r.taskId})).toMatchObject({ok: true, done: true});
    });
});

describe("#141 planner: facts from the newest usable answer, pinned in the plan", () => {
    it("happy: arch met, disk met, the plan pins the task and the present images", async () => {
        const w = await world();
        const {taskId} = await answered(w, {result: result()});
        const c = await h.plan(w, {approve: false});
        const {plan} = await planOf(c.planId);
        expect(plan.target.host_facts).toMatchObject({task_id: taskId, arch: "amd64", free_disk_bytes: 1e12, images_present: ASKED.map((ref) => ({ref, platforms: ["amd64"]}))});
        expect(pre(plan, "free_disk")).toMatchObject({state: "met", checked_by: "dashboard"});
        // two services ("bad1", "bad2") were never asked, so the arch check stays honestly deferred
        expect(pre(plan, "arch_compat")).toMatchObject({state: "deferred", checked_by: "agent"});
    });
    it("arch mismatch on a present image blocks; everything present and matching is met", async () => {
        const w = await world(HC, false);
        await answered(w, {result: result({arch: "arm64", images: [present(NGINX, "amd64"), present("postgres:16", "arm64")].sort((a, b) => (a.ref < b.ref ? -1 : 1))})});
        const bad = (await planOf((await h.plan(w, {approve: false})).planId)).plan;
        expect(bad.blockers).toContain("arch_mismatch");
        await answered(w, {result: result({arch: "arm64", images: ASKED.map((r) => present(r, "arm64"))})});
        const good = (await planOf((await h.plan(w, {approve: false})).planId)).plan;
        expect(pre(good, "arch_compat")).toMatchObject({state: "met"});
    });
    it("docker_unavailable: no image counts, arch deferred, disk still met", async () => {
        const w = await world();
        await answered(w, {result: result({images: ASKED.map((ref) => ({ref, state: "docker_unavailable", platforms: null}))})});
        const {plan} = await planOf((await h.plan(w, {approve: false})).planId);
        expect(plan.target.host_facts?.images_present).toEqual([]);
        expect(pre(plan, "arch_compat")).toMatchObject({state: "deferred", checked_by: "agent"});
        expect(pre(plan, "free_disk")).toMatchObject({state: "met"});
    });
    it("statvfs_failed: free space unknown ⇒ disk deferred to the agent", async () => {
        const w = await world();
        await answered(w, {result: result({free_disk_bytes: null, free_disk_reason: "statvfs_failed"})});
        const {plan} = await planOf((await h.plan(w, {approve: false})).planId);
        expect(plan.target.host_facts?.free_disk_bytes).toBeNull();
        expect(pre(plan, "free_disk")).toMatchObject({state: "deferred", checked_by: "agent"});
    });
    it("too little space blocks with insufficient_disk", async () => {
        const w = await world();
        await answered(w, {result: result({free_disk_bytes: 1})});
        const {plan} = await planOf((await h.plan(w, {approve: false})).planId);
        expect(plan.blockers).toContain("insufficient_disk");
    });
    it.each([
        ["a failed task", {status: "failed" as const, reason: "payload_invalid"}, null],
        ["a malformed result", {result: {arch: "x86_64", free_disk_bytes: 1, free_disk_reason: null, images: []}}, null],
        ["refs that are not the signed payload", {result: result({images: [present("other:1")]})}, null],
        ["an answer older than 10 minutes", {result: result()}, 10 * 60_000 + 1000],
        ["an answer of a previous enrolment", {result: result()}, "reenrol"],
    ])("%s: the plan has no facts (today's behaviour)", async (_n, reply, after) => {
        const w = await world();
        const {taskId} = await answered(w, reply as Reply);
        if (typeof after === "number") h.advance(after);
        if (after === "reenrol") await pool.query("update fork_agent_task set enroll_id=gen_random_uuid() where id=$1", [taskId]);
        const {plan} = await planOf((await h.plan(w, {approve: false})).planId);
        expect("host_facts" in plan.target).toBe(false);
        expect(pre(plan, "free_disk")).toMatchObject({state: "deferred", checked_by: "agent"});
        expect(pre(plan, "arch_compat")).toMatchObject({state: "deferred", checked_by: "agent"});
    });
    it("an answer timestamped after the plan's clock is not used", async () => {
        const w = await world();
        const {taskId} = await answered(w, {result: result()});
        await pool.query("update fork_agent_task set finished_at=$2 where id=$1", [taskId, new Date(h.now().getTime() + 60_000)]);
        const {plan} = await planOf((await h.plan(w, {approve: false})).planId);
        expect("host_facts" in plan.target).toBe(false);
    });
    it("a newer FAILED host-facts task or a newer task of another type never hides the newest succeeded answer", async () => {
        const w = await world();
        const {taskId} = await answered(w, {result: result()});
        h.advance(1000);
        await answered(w, {status: "failed", reason: "deadline_exceeded"});
        h.advance(1000);
        // a newer succeeded task of another type whose result happens to look like host facts
        const {enqueueRestoreTask} = await import("@/fork/restore-tasks/enqueue");
        const p = await enqueueRestoreTask(h.deps(w, await h.user("admin")) as never, {type: "restore_probe", agentId: w.agent});
        if (!p.ok) throw new Error(`probe: ${p.code}`);
        await h.agentStep(w, {restore_probe: {result: result({free_disk_bytes: 1})}}, {caps: HC});
        const {plan} = await planOf((await h.plan(w, {approve: false})).planId);
        expect(plan.target.host_facts?.task_id).toBe(taskId);
        expect(plan.target.host_facts?.free_disk_bytes).toBe(1e12);
    });
    it("only the NEWEST answer is considered (a newer bad one is not skipped for an older good one)", async () => {
        const w = await world();
        await answered(w, {result: result()});
        h.advance(1000);
        await answered(w, {result: result({images: [present("other:1")]})});
        const {plan} = await planOf((await h.plan(w, {approve: false})).planId);
        expect("host_facts" in plan.target).toBe(false);
    });
    it("an agent without the capability: the plan is byte-for-byte today's (no host_facts, same digest as a plan made before any answer)", async () => {
        const w = await world(CAPS);
        const a = await planOf((await h.plan(w, {approve: false})).planId);
        const b = await planOf((await h.plan(w, {approve: false})).planId);
        expect("host_facts" in a.plan.target).toBe(false);
        expect(b.row.inputsDigest).toBe(a.row.inputsDigest);
    });
});

describe("#141 freshness: the plan is re-checked on the facts it pinned", () => {
    it("stays fresh after a newer answer and after the 10 minute window; turns stale when the pinned answer is gone", async () => {
        const w = await world();
        await answered(w, {result: result()});
        const c = await h.plan(w, {approve: false});
        const {row} = await planOf(c.planId);
        const fresh = () => checkPlanFresh({db: t.db, now: h.now}, row);
        expect(await fresh()).toEqual({fresh: true});
        await answered(w, {result: result({free_disk_bytes: 5})});
        expect(await fresh()).toEqual({fresh: true});
        h.advance(30 * 60_000);
        expect(await fresh()).toEqual({fresh: true});
        await pool.query("delete from fork_agent_task where id=$1", [RestorePlanV1.parse(row.plan).target.host_facts?.task_id]);
        expect(await fresh()).toMatchObject({fresh: false, code: "stale"});
    });
    it("a plan made without facts never picks facts up later (stays fresh)", async () => {
        const w = await world();
        const c = await h.plan(w, {approve: false});
        const {row} = await planOf(c.planId);
        await answered(w, {result: result()});
        expect(await checkPlanFresh({db: t.db, now: h.now}, row)).toEqual({fresh: true});
    });
});

describe("#141 result storage", () => {
    it("a valid 64-image result is stored uncut in its closed form; an invalid one keeps the generic redacted form", async () => {
        const w = await world();
        const many = Array.from({length: 64}, (_, i) => ({ref: `img${String(i).padStart(2, "0")}/${"x".repeat(300)}:1`, state: "absent", platforms: null}));
        const {taskId} = await answered(w, {result: result({images: many})});
        const [row] = await h.q("select result from fork_agent_task where id=$1", [taskId]);
        expect(row.result.images).toHaveLength(64);
        expect(row.result.images[63].ref).toBe(many[63].ref);
        const {taskId: bad} = await answered(w, {result: {...result({images: many}), extra: 1}});
        const [b] = await h.q("select result from fork_agent_task where id=$1", [bad]);
        expect(b.result.images?.length ?? 0).toBeLessThan(64);
    });
});
