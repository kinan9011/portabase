import {randomUUID} from "node:crypto";
import {describe, expect, it} from "vitest";
import type {StackInventoryV1} from "@/fork/inventory/schema";
import {carryOver, composeUpDone, runIneligibility, volumeMapOf, type SourcePolicy} from "@/fork/restore-run/adopt";
import type {Action} from "@/fork/restore/schema";
import {RestoreRunView, toRestoreRunView, type RunRow} from "@/fork/restore-run/view";
import {cleanInventory} from "@/fork/__tests__/w09-fixtures";

/** #148: the pure parts of "Protect this stack again": run preconditions, volume mapping, carry-over, the view field. */
const T = new Date();
const run = (over: Partial<RunRow> = {}): RunRow => ({
    id: randomUUID(), organizationId: randomUUID(), stackId: randomUUID(), planId: randomUUID(), planHash: "a".repeat(64), rpId: randomUUID(), rpSequence: 3, targetAgentId: randomUUID(), targetAgentName: "new-host",
    purpose: "restore", mode: "new_stack", state: "succeeded", reason: null, failedStep: null, verification: "started",
    steps: [{name: "compose_up", status: "done", attempts: 1, errors: 0}], confirmation: "typed", acceptMissingInputs: false,
    policyApproval: null, policyApprovalSha256: null, policyApprovedBy: null, policyApprovedAt: null, services: [], trigger: "manual", scheduledFor: null, integrity: null,
    wipeState: null, wipeReason: null, wipeStartedAt: null, wipeFinishedAt: null, wipeBy: null, cancelRequestedAt: null, cancelRequestedBy: null, startedBy: "u", createdAt: T, deadlineAt: T, finishedAt: T, updatedAt: T, ...over,
});
const action = (o: Partial<Action> & Pick<Action, "kind" | "op">): Action => ({
    id: "a000000000000", order: 1, phase: "data", risk: "safe", destructive: false, resource_key: null, artifact_ids: [], expect: {plaintext_sha256: null, plaintext_size: null},
    source: {role: null, dbms: null, member: null, original_path: null, service: null}, destination: {kind: "volume", name: null, path: null, relative_path: null}, reasons: [], ...o,
});
const volAction = (src: string, dest: string, op: Action["op"] = "create") => action({kind: "restore_volume", op, resource_key: `volume:${src}`, destination: {kind: "volume", name: dest, path: null, relative_path: null}});

/** The restored stack: project `app2`, its volume renamed by the restore (`app_data` → `app2_data`), a postgres service `db` and a sqlite service `lite`. */
function targetInv(): StackInventoryV1 {
    const inv = cleanInventory({stack: {compose_project: "app2", display_name: "app2", compose_read: "arcane_compose", working_dir_hint: "/srv/restore/app2", config_files_hint: ["/srv/restore/app2/compose.yml"]}});
    inv.mounts = inv.mounts.map((m) => (m.kind === "named_volume" ? {...m, volume_name: "app2_data"} : {...m, host_path_hint: "/srv/restore/app2/uploads"}));
    inv.volumes = [{name: "app2_data", driver: "local", in_use_by: ["web"], ownership: "stack_owned"}];
    inv.env_files = [];
    inv.services.push({name: "db", state: "running", image: {ref: "postgres:16", pinned: false, built_locally: false}, ports: [], networks: [], mounts: [], env_keys: [], database_hint: {engine: "postgresql", basis: "image"}});
    inv.services.push({name: "lite", state: "running", image: {ref: "app:1", pinned: false, built_locally: false}, ports: [], networks: [], mounts: [], env_keys: [], database_hint: {engine: "sqlite", basis: "image"}});
    return inv;
}
const SCHEDULE = {preset: "daily", timezone: "Europe/Berlin", hour: 2, minute: 30};
const RETENTION = {keep_last: 5, daily: 7, weekly: 4, monthly: 6, yearly: 1};
const src = (selection: Record<string, unknown>, o: Partial<SourcePolicy> = {}): SourcePolicy => ({selection, schedule: SCHEDULE, policy: RETENTION, storageChannelIds: ["c1", "c2"], acceptedExclusions: [], ...o});
const PLAN = {actions: [volAction("app_data", "app2_data"), volAction("skipped_vol", "other", "skip"), action({kind: "restore_path", op: "create", resource_key: "volume:weird", destination: {kind: "path", name: null, path: "/x", relative_path: null}})]};

describe("#148 run preconditions (first failing wins; verified_by_probe is NOT required)", () => {
    it("eligible: succeeded + restore + new_stack + started|verified_by_probe + a target agent", () => {
        expect(runIneligibility(run())).toBeNull();
        expect(runIneligibility(run({verification: "verified_by_probe"}))).toBeNull();
    });
    it.each([
        [{state: "failed"}, "run_not_succeeded"], [{state: "running"}, "run_not_succeeded"], [{state: "incomplete"}, "run_not_succeeded"],
        [{purpose: "test_restore"}, "purpose_not_eligible"], [{mode: "selective"}, "mode_not_eligible"],
        [{verification: "data_only"}, "no_compose"], [{verification: null}, "no_compose"], [{verification: "data_verified"}, "no_compose"],
        [{targetAgentId: null}, "target_agent_gone"],
        [{state: "failed", purpose: "test_restore"}, "run_not_succeeded"], [{purpose: "test_restore", mode: "selective"}, "purpose_not_eligible"], [{mode: "selective", verification: "data_only"}, "mode_not_eligible"], [{verification: "data_only", targetAgentId: null}, "no_compose"],
    ] as const)("%o ⇒ %s", (over, reason) => {
        expect(runIneligibility(run(over as Partial<RunRow>))).toBe(reason);
    });
    it("Docker evidence = the run's compose_up step is done (pending/failed is not evidence)", () => {
        expect(composeUpDone(run())).toBe(true);
        expect(composeUpDone(run({steps: [{name: "compose_up", status: "failed", attempts: 1, errors: 1}]}))).toBe(false);
        expect(composeUpDone(run({steps: [{name: "check_services", status: "done", attempts: 1, errors: 0}]}))).toBe(false);
    });
});

describe("#148 carry-over of the old stack's policy", () => {
    it("volume map: only non-skipped restore_volume actions with a volume destination", () => {
        expect([...volumeMapOf(PLAN)]).toEqual([["app_data", "app2_data"]]);
        expect([...volumeMapOf({actions: [volAction("a_x", "")]})]).toEqual([]);
        expect([...volumeMapOf({actions: [action({kind: "restore_volume", op: "create", resource_key: "db:x", destination: {kind: "volume", name: "y", path: null, relative_path: null}})]})]).toEqual([]);
        expect([...volumeMapOf({actions: [action({kind: "restore_volume", op: "create", resource_key: "volume:a", destination: {kind: "path", name: "y", path: null, relative_path: null}})]})]).toEqual([]);
    });
    it("schedule, retention and channels are copied as they are; methods are kept", () => {
        const {carried} = carryOver(src({composeMethod: "archive", bindMethod: "snapshot"}), PLAN, targetInv(), []);
        expect(carried.schedule).toEqual(SCHEDULE);
        expect(carried.retention).toEqual(RETENTION);
        expect(carried.storageChannelIds).toEqual(["c1", "c2"]);
        expect(carried.selection).toMatchObject({composeMethod: "archive", bindMethod: "snapshot"});
    });
    it("volume keys follow the restore's rename; keys the new machine does not have are dropped and listed", () => {
        const {carried, notCarried} = carryOver(src({includeKeys: ["volume:app_data", "dir:/srv/app"], excludeKeys: ["mount:m:0000000000000002", "volume:gone"]}), PLAN, targetInv(), []);
        expect(carried.selection.includeKeys).toEqual(["volume:app2_data"]);
        expect(carried.selection.excludeKeys).toEqual(["mount:m:0000000000000002"]); // mount ids are stable across the restore here: still known
        expect(notCarried.keys.sort()).toEqual(["dir:/srv/app", "volume:gone"]);
    });
    it("a dump DB of a service the new machine has is kept; sqlite inputs are always dropped (old-machine path); unknown services are dropped", () => {
        const {carried, notCarried} = carryOver(src({databases: {db: {kind: "dump", host: "db", port: 5432, username: "u", database: "d"}, lite: {kind: "sqlite", path: "/data/app.db"}, ghost: {kind: "dump", host: "ghost", port: 5432, username: "u", database: "d"}}}), PLAN, targetInv(), []);
        expect(Object.keys(carried.selection.databases)).toEqual(["db"]);
        expect(notCarried.databases).toEqual(["ghost", "lite"]);
    });
    it("a dump that no longer validates is dropped (host rule)", () => {
        const {carried, notCarried} = carryOver(src({databases: {db: {kind: "dump", host: "localhost", port: 5432, username: "u", database: "d"}}}), PLAN, targetInv(), []);
        expect(carried.selection.databases).toEqual({});
        expect(notCarried.databases).toEqual(["db"]);
    });
    it("manual sources that do not validate on the new machine (no allowed roots) are dropped and counted", () => {
        const {carried, notCarried} = carryOver(src({manual: [{path: "/opt/extra", covers: ["volume:app2_data"]}]}), PLAN, targetInv(), []);
        expect(carried.selection.manual).toEqual([]);
        expect(notCarried.manual).toBe(1);
    });
    it("stop services and accepted gaps are kept only when the new machine has them (accepted keys renamed too)", () => {
        const {carried, notCarried} = carryOver(src({stop: ["web", "gone"]}, {acceptedExclusions: ["volume:app_data", "env:/srv/app/stack.env"]}), PLAN, targetInv(), []);
        expect(carried.selection.stop).toEqual(["web"]);
        expect(notCarried.stop).toBe(1);
        expect(carried.acceptedExclusions).toEqual(["volume:app2_data"]);
        expect(notCarried.accepted).toBe(1);
    });
    it("an unreadable stored selection falls back to defaults (nothing invented)", () => {
        const {carried, notCarried} = carryOver(src({includeKeys: "not-a-list"}), PLAN, targetInv(), []);
        expect(carried.selection).toMatchObject({includeKeys: [], excludeKeys: [], databases: {}, manual: [], stop: []});
        expect(notCarried).toEqual({keys: [], databases: [], manual: 0, accepted: 0, stop: 0});
    });
    it("the list of dropped keys is bounded (50)", () => {
        const many = Array.from({length: 80}, (_, i) => `volume:v${i}x`);
        expect(carryOver(src({excludeKeys: many}), PLAN, targetInv(), []).notCarried.keys).toHaveLength(50);
    });
});

describe("#148 run view: adoption", () => {
    const EXTRA = {awaiting: null, overrides: {applicable: false, missingRequired: 0, frozen: false}, targetProject: "app2"};
    const AV = {state: "available" as const, reason: null, targetStackId: randomUUID(), allowed: true};
    it("present only while reattach_backups is a next step", () => {
        expect(toRestoreRunView(run(), [], {...EXTRA, adoption: AV}).adoption).toEqual(AV);
        expect(toRestoreRunView(run({state: "failed", reason: "stale", verification: null}), [], {...EXTRA, adoption: AV}).adoption).toBeNull();
        expect(toRestoreRunView(run({purpose: "test_restore"}), [], {...EXTRA, adoption: AV}).adoption).toBeNull();
        expect(toRestoreRunView(run(), [], EXTRA).adoption).toBeNull();
    });
    it("protected / unavailable states carry a closed reason only; anything else is rejected by the strict schema", () => {
        const v = toRestoreRunView(run(), [], {...EXTRA, adoption: {state: "unavailable", reason: "target_stack_not_found", targetStackId: null, allowed: false}});
        expect(v.adoption).toEqual({state: "unavailable", reason: "target_stack_not_found", targetStackId: null, allowed: false});
        expect(RestoreRunView.safeParse({...v, adoption: {...v.adoption, reason: "Agent said: boom"}}).success).toBe(false);
        expect(RestoreRunView.safeParse({...v, adoption: {...v.adoption, name: "x"}}).success).toBe(false);
        expect(RestoreRunView.safeParse({...v, adoption: {...v.adoption, targetStackId: "/etc/passwd"}}).success).toBe(false);
    });
});
