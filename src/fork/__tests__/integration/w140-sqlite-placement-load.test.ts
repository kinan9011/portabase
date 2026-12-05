import type {Pool} from "pg";
import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {freshForkDb, seedAgent, seedConnection, seedEnvironment, seedOrg, seedRp, seedStack, type W04Db} from "@/fork/__tests__/w04-helpers";
import {kumaInventory} from "@/fork/__tests__/w16-fixtures";
import {P, seedUser} from "@/fork/__tests__/w16-world";
import {contentHash} from "@/fork/inventory/schema";
import {RestorePlanV1} from "@/fork/restore/schema";
import {createRestorePlan, type RestoreDeps} from "@/fork/restore/service";

/** #140 end to end on a real database: the placement stored in `fork_stack_policy.selection` defaults the persisted restore plan's sqlite action. */
let t: W04Db; let pool: Pool;
beforeAll(async () => { t = await freshForkDb(); pool = t.pool; });
afterAll(async () => { await t?.drop(); });

const req = (rpId: string, agent: string) => ({rpId, targetAgentId: agent, purpose: "restore" as const, mode: "new_stack" as const, mappings: {target_project: null, restore_root: "/srv/restore", volumes: null, select: null, sqlite: null}});

async function world() {
    const inv = kumaInventory();
    const org = await seedOrg(pool); const admin = await seedUser(pool);
    const conn = await seedConnection(pool, org); const srcEnv = await seedEnvironment(pool, conn, null, null, "src");
    const stack = await seedStack(pool, org, srcEnv, "uptime-kuma");
    await pool.query("insert into fork_stack_inventory (stack_id, version, content_hash, inventory) values ($1,1,$2,$3)", [stack, contentHash(inv), JSON.stringify(inv)]);
    const rp = await seedRp(pool, stack, {status: "verified"});
    await pool.query("update fork_recovery_point set manifest_sha256=$2, manifest_sig_kid='0123456789ab', inventory_version=1, inventory_hash=$3 where id=$1", [rp, "a".repeat(64), contentHash(inv)]);
    const chan = (await pool.query("insert into storage_channel (organization_id, provider, name, config, enabled) values ($1,'s3','x','{}',true) returning id", [org])).rows[0].id;
    const srcs: [string, string, string, string][] = [["compose", "dir:/opt/stacks/uptime-kuma", "files", "compose_uk"], ["volume", "volume:uptime-kuma_data", "docker-volume", "vol_uk"], ["db", "db:uptime-kuma", "sqlite", "db_uk"]];
    for (const [n, [role, key, dbms, member]] of srcs.entries()) {
        const sid = (await pool.query("insert into fork_stack_source (stack_id, role, resource_key, origin, dbms, engine, member_name, covers_keys, desired_hash) values ($1,$2,$3,'discovered',$4,'archive',$5,$6,$7) returning id", [stack, role, key, dbms, member, [key], "c".repeat(64)])).rows[0].id;
        await pool.query(`insert into fork_recovery_point_artifact (rp_id, stack_source_id, source_name, engine, archive_kind, encrypted, channel_id, channel_kind, plaintext_sha256, plaintext_size, required, presence)
            values ($1,$2,$3,$4,'archive_enc',true,$5,'s3',$6,10,true,'present')`, [rp, sid, member, dbms, chan, String(n + 1).repeat(64)]);
    }
    const agent = await seedAgent(pool, org, "restore-host");
    await pool.query("insert into fork_agent_enrollment (agent_id, credential_hash, task_key_enc, pin_fingerprint, enrolled_by, capabilities) values ($1,$2,'{}','ffffffff','u','{restore.target.v1,compose.render.v1}')", [agent, "d".repeat(64)]);
    const tgt = await seedEnvironment(pool, conn, agent, "restore-host", "tgt");
    await pool.query("update fork_arcane_environment set last_sync_status='ok', last_sync_at=now() where id=$1", [tgt]);
    const d: RestoreDeps = {db: t.db, principal: P(admin, "user", [org, "admin"]), configAllowed: async () => true};
    return {stack, rp, agent, d};
}
const setSelection = (stack: string, databases: Record<string, unknown> | null) =>
    pool.query(`insert into fork_stack_policy (stack_id, selection) values ($1,$2) on conflict (stack_id) do update set selection = excluded.selection`, [stack, JSON.stringify(databases === null ? {} : {databases})]);
async function sqliteAction(w: Awaited<ReturnType<typeof world>>) {
    const r = await createRestorePlan(w.d, req(w.rp, w.agent));
    if (!r.ok) throw new Error(`refused: ${r.code}`);
    const row = (await pool.query("select plan, plan_hash from fork_restore_plan where id=$1", [r.planId])).rows[0];
    const plan = RestorePlanV1.parse(row.plan);
    return {action: plan.actions.find((a) => a.kind === "restore_sqlite_file")!, plan, hash: row.plan_hash as string};
}
const SQLITE = {kind: "sqlite", path: "/fork-sqlite/uptime-kuma/kuma.db"};

describe("#140 loader + service with a real policy row", () => {
    it("old policy (no placement keys) ⇒ unresolved as before; stored placement ⇒ replace into the restored volume; hash differs; stale stored value ⇒ rejected", async () => {
        const w = await world();
        await setSelection(w.stack, {"uptime-kuma": SQLITE});
        const none = await sqliteAction(w);
        expect(none.action).toMatchObject({op: "stage_only", reasons: ["sqlite_placement_unresolved"]});

        await setSelection(w.stack, {"uptime-kuma": {...SQLITE, volume: "uptime-kuma_data", relative_path: "kuma.db"}});
        const placed = await sqliteAction(w);
        expect(placed.action).toMatchObject({op: "replace", risk: "safe", destination: {kind: "volume", name: "uptime-kuma_data", relative_path: "kuma.db"}});
        expect(placed.plan.decisions.some((x) => x.code === "sqlite_placement_unresolved")).toBe(false);
        expect(placed.hash).not.toBe(none.hash);

        await setSelection(w.stack, {"uptime-kuma": {...SQLITE, volume: "uptime-kuma_data", relative_path: "../escape.db"}});
        const stale = await sqliteAction(w);
        expect(stale.action).toMatchObject({op: "stage_only", risk: "blocked", reasons: ["sqlite_mapping_rejected"]});
        expect(stale.plan.outcome).toBe("blocked");

        await setSelection(w.stack, {"uptime-kuma": {...SQLITE, volume: "uptime-kuma_data"}});
        expect((await sqliteAction(w)).action).toMatchObject({risk: "blocked", reasons: ["sqlite_mapping_rejected"]});
    });
    it("an unchanged policy gives the same plan hash on re-plan (no churn between runs)", async () => {
        const w = await world();
        await setSelection(w.stack, {"uptime-kuma": {...SQLITE, volume: "uptime-kuma_data", relative_path: "kuma.db"}});
        const a = await sqliteAction(w); const b = await sqliteAction(w);
        expect(b.plan.inputs_digest).toBe(a.plan.inputs_digest);
    });
});
