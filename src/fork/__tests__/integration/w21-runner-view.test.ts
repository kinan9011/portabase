import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import type {Pool} from "pg";
import {afterAll, beforeAll, beforeEach, describe, expect, it} from "vitest";
import {enrolAgent} from "@/fork/agent-channel/admin";
import {decodeBundle} from "@/fork/agent-channel/bundle";
import {forkAgentEnrollment} from "@/fork/db/schema/agent-channel";
import {resetRateLimits} from "@/fork/net/rate-limit";
import {designateRunner, requestRunnerProbe, setRunnerTargets, type RunnerDeps} from "@/fork/runner/service";
import {RUNNER_PRECHECK_MAX_AGE_MS} from "@/fork/mirror/vocab";
import {loadRunnerView} from "@/fork/runner/view";
import {RUNNER_UI_MAX_AGE_MS} from "@/fork/runner/view-model";
import {eq} from "drizzle-orm";
import {freshForkDb, seedAgent, seedBackup, seedChannel, seedOrg, type W04Db} from "@/fork/__tests__/w04-helpers";
import {testKeypair} from "@/fork/__tests__/w14-fixtures";

// #202: the DB side of the runner panel. Real Postgres; verdicts come from the service, the view only selects named columns.
let t: W04Db; let pool: Pool; let kek: string; let org: string; let admin: string;
const key = testKeypair(); const PASSWORD = `pw-${randomUUID()}`;
const ENV = {FORK_ALLOW_INSECURE_LOOPBACK: false, FORK_AGENT_TASK_TTL_MINUTES: 10, FORK_AGENT_LEASE_SECONDS: 60};
const RUNNER_CAPS = ["channel.v1", "channel-maint.v1", "noop.v1", "runner.v1"];
const SERVER = "https://dash.example.test";
const resolve = async (h: string) => (h === "mail.prod.example" ? ["10.20.30.25"] : []);

beforeAll(async () => {
    t = await freshForkDb(); pool = t.pool; kek = mkdtempSync(path.join(tmpdir(), "w21v-kek-")); org = await seedOrg(pool);
    admin = randomUUID();
    await pool.query(`insert into "user" (id, name, email, email_verified, role) values ($1,'admin',$2,true,'admin')`, [admin, `${admin}@t.test`]);
    const {hashPassword} = await import("better-auth/crypto");
    await pool.query(`insert into account (id, account_id, provider_id, user_id, password, created_at, updated_at) values ($1,$2,'credential',$3,$4,now(),now())`, [randomUUID(), admin, admin, await hashPassword(PASSWORD)]);
});
afterAll(async () => { await t?.drop(); rmSync(kek, {recursive: true, force: true}); });
beforeEach(() => resetRateLimits());

const deps = (): RunnerDeps => ({
    db: t.db, principal: {userId: admin, systemRole: "admin", memberships: []}, kekDir: kek, now: () => new Date(), serverUrl: () => SERVER, env: () => ENV, resolve,
    keys: {master: async () => Buffer.alloc(32), signing: async () => ({privateKeyPem: key.privateKey, publicKeyPem: key.publicKey})}, configAllowed: async () => true, mirrorsEnabled: () => true});
async function enrolled(name: string, caps: string[] = RUNNER_CAPS) {
    const agentId = await seedAgent(pool, org, name);
    const r = await enrolAgent(deps(), {agentId, password: PASSWORD});
    if (!r.ok) throw new Error(`enrol: ${r.code}`);
    void decodeBundle(r.bundle);
    await t.db.update(forkAgentEnrollment).set({capabilities: caps}).where(eq(forkAgentEnrollment.agentId, agentId));
    return agentId;
}
async function designated(name: string, caps?: string[]) {
    const agentId = await enrolled(name, caps);
    const r = await designateRunner(deps(), {agentId, password: PASSWORD});
    if (!r.ok) throw new Error(`designate: ${r.code}`);
    return agentId;
}
const rowOf = async (id: string) => (await loadRunnerView(t.db, {serverUrl: SERVER})).agents.find((a) => a.agentId === id);

describe("loadRunnerView (real DB)", () => {
    it("lists enrolled and designated agents only; deleted agents and bare agents are left out", async () => {
        const bare = await seedAgent(pool, org, "bare-agent");
        const gone = await enrolled("gone-agent");
        await pool.query("update agents set deleted_at = now() where id = $1", [gone]);
        const plain = await enrolled("plain-agent");
        const ids = (await loadRunnerView(t.db, {serverUrl: SERVER})).agents.map((a) => a.agentId);
        expect(ids).toContain(plain);
        expect(ids).not.toContain(bare);
        expect(ids).not.toContain(gone);
    });

    it("an enrolled agent that is not designated is 'Not a runner'", async () => {
        const id = await enrolled("not-designated");
        expect(await rowOf(id)).toMatchObject({enrolled: true, designated: false, designatedAt: null, state: {kind: "not_runner"}, targets: [], adminTargetCount: 0});
    });

    it("designated: never checked → unchecked; pending probe → checking; no runner.v1 → awaiting_role", async () => {
        const id = await designated("runner-a");
        expect(await rowOf(id)).toMatchObject({designated: true, state: {kind: "unchecked"}});
        expect(await requestRunnerProbe(deps(), {agentId: id})).toMatchObject({ok: true});
        expect(await rowOf(id)).toMatchObject({state: {kind: "checking"}});
        const bare = await designated("runner-nocap", ["channel.v1", "noop.v1"]);
        expect(await rowOf(bare)).toMatchObject({designated: true, state: {kind: "awaiting_role"}});
    });

    it("designated agent that later owns a database → 'Designated, cannot be used'", async () => {
        const id = await designated("runner-dbowner");
        await seedBackup(pool, id, await seedChannel(pool, org));
        expect(await rowOf(id)).toMatchObject({designated: true, state: {kind: "ineligible", reason: "agent_has_databases"}});
    });

    it("admin targets round-trip into the view; the serialised view carries no secret columns", async () => {
        const id = await designated("runner-targets");
        const set = await setRunnerTargets(deps(), {agentId: id, targets: [{kind: "tcp", host: "10.20.30.40", port: 5432, class: "database", label: "prod-db"}, {kind: "dns_name", host: "mail.prod.example", class: "smtp", label: "mail"}]});
        expect(set).toMatchObject({ok: true});
        const row = await rowOf(id);
        expect(row?.adminTargetCount).toBe(2);
        expect(row?.targets).toEqual([{kind: "tcp", host: "10.20.30.40", port: 5432, class: "database", label: "prod-db"}, {kind: "dns_name", host: "mail.prod.example", class: "smtp", label: "mail"}]);
        const json = JSON.stringify(await loadRunnerView(t.db, {serverUrl: SERVER}));
        for (const needle of ["credentialHash", "credential_hash", "taskKeyEnc", "task_key_enc", "payloadEnc", "payload_enc", "envelope", "signature", "lastProbeTargets", "last_probe_targets", "token"]) expect(json).not.toContain(needle);
        expect(Object.keys(row!).sort()).toEqual(["adminTargetCount", "agentId", "designated", "designatedAt", "enrolled", "name", "state", "targets"]);
    });
});

describe("freshness window", () => {
    // the panel must say "Isolated" for exactly the window the mirror gate enforces; a probe result older than that needs the full lease flow, so pin the wiring instead
    it("the loader passes the mirror gate's window to runnerIsolation, unchanged", () => {
        expect(RUNNER_UI_MAX_AGE_MS).toBe(RUNNER_PRECHECK_MAX_AGE_MS);
        expect(readFileSync(path.join(process.cwd(), "src/fork/runner/view.ts"), "utf8")).toContain("maxAgeMs: RUNNER_UI_MAX_AGE_MS,");
    });
});
