import {describe, expect, it} from "vitest";
import {validatePayload} from "@/fork/agent-channel/tasks";
import {CAPABILITY_RE, KNOWN_CAPABILITIES, TASK_REQUIRES, VOLUME_SCAN_CAPABILITY} from "@/fork/agent-channel/vocab";
import {planRestore} from "@/fork/restore/plan";
import type {PlanInputV1} from "@/fork/restore/schema";
import {BuildError, buildVerifyPayload, engineCheckCount, volumeScanArtifacts, volumeScanCount, type BuildInput} from "@/fork/restore-tasks/build";
import {art, kumaInput, planInput, u} from "@/fork/__tests__/w16-fixtures";

/** D6 (#164): `restore_verify.volumes` on the dashboard side. The agent's `VerifyBody` is `deny_unknown_fields`, so the key must be ABSENT whenever it is not asked for. */
const RID = u(900), PLAN = u(901);
const SHA = "b".repeat(64);
const testEnv = [{id: u(70), name: "scratch", host_role: "test" as const, allowed_path_roots: [], facts_fresh: true}];
const toTest = (i: PlanInputV1) => { i.purpose = "test_restore"; i.target.environments = testEnv; };
const planOf = (input: PlanInputV1) => planRestore(input).plan;
const bi = (plan: ReturnType<typeof planOf>): BuildInput => {
    const indexOf = new Map<string, number>();
    plan.actions.filter((a) => a.op !== "skip" && a.artifact_ids[0]).forEach((a, ix) => { indexOf.set(a.artifact_ids[0], ix); });
    return {restoreId: RID, planId: PLAN, planHash: "a".repeat(64), plan, approvals: [], indexOf};
};
const allVolumes = (i: BuildInput) => new Set(i.plan.actions.filter((a) => a.kind === "restore_volume").map((a) => i.indexOf.get(a.artifact_ids[0])!));
const kumaTest = () => planOf(kumaInput(toTest)); // compose dir + volume + sqlite
/** compose dir + volume, no database artifact: the "sqlite only inside the volume archive" shape */
const volumeOnly = () => planOf(planInput((i) => { toTest(i); i.artifacts = i.artifacts.slice(0, 2); }));
const body = (o: Record<string, unknown>) => {
    const p = kumaTest();
    return {...buildVerifyPayload(bi(p), SHA), ...o} as never;
};

describe("D6 VerifyPayload schema matrix", () => {
    const ok = (o: Record<string, unknown>) => expect(validatePayload("restore_verify", body(o))).toBeNull();
    const no = (o: Record<string, unknown>) => expect(validatePayload("restore_verify", body(o))).not.toBeNull();
    const chk = (n: number) => Array.from({length: n}, (_, i) => ({index: i, engine: "sqlite"}));
    it("checks only (today's payload, no volumes key) stays valid", () => ok({}));
    it("volumes only (checks empty) is valid", () => ok({checks: [], volumes: [3]}));
    it("checks and volumes together are valid", () => ok({volumes: [7, 8]}));
    it("neither is refused (no volumes key, and an empty volumes list)", () => { no({checks: []}); no({checks: [], volumes: []}); });
    it("checks + volumes above 100 is refused, exactly 100 is fine", () => { ok({checks: chk(60), volumes: Array.from({length: 40}, (_, i) => 100 + i)}); no({checks: chk(60), volumes: Array.from({length: 41}, (_, i) => 100 + i)}); });
    it("volumes alone above 100 is refused", () => no({checks: [], volumes: Array.from({length: 101}, (_, i) => i)}));
    it("duplicate volume index and an index in both lists are refused; a duplicate CHECK index stays schema-valid (shared vector verify_duplicate_index, the agent refuses it)", () => {
        no({checks: [], volumes: [4, 4]});
        no({checks: [{index: 5, engine: "sqlite"}], volumes: [5]});
        ok({checks: [{index: 1, engine: "sqlite"}, {index: 1, engine: "postgresql"}]});
    });
    it("volume index out of range, negative, fractional or not a number is refused", () => { no({checks: [], volumes: [2000]}); no({checks: [], volumes: [-1]}); no({checks: [], volumes: [1.5]}); no({checks: [], volumes: ["1"]}); });
    it("unknown keys stay refused (strict object)", () => { no({extra: 1}); no({checks: [], volumes: [1], volume_scan: true}); });
});

describe("D6 volume scan capability", () => {
    it("is a valid, known capability string and is NOT part of restore_verify's signed `requires`", () => {
        expect(VOLUME_SCAN_CAPABILITY).toBe("test-restore.volume-scan.v1");
        expect(CAPABILITY_RE.test(VOLUME_SCAN_CAPABILITY)).toBe(true);
        expect(KNOWN_CAPABILITIES).toContain(VOLUME_SCAN_CAPABILITY);
        expect(TASK_REQUIRES.restore_verify).toEqual(["restore.target.v1", "test-restore.v1"]); // envelope + cross-language vectors unchanged
    });
});

describe("D6 volumeScanCount / buildVerifyPayload", () => {
    it("counts staged volume archives that no engine check covers", () => {
        expect(volumeScanCount(volumeOnly())).toBe(1);
        expect(engineCheckCount(volumeOnly()).checkable).toBe(0);
        expect(volumeScanCount(kumaTest())).toBe(1); // the volume archive is a different artifact than the sqlite file
    });
    it("no volume scan requested: the payload has NO volumes key (byte-identical to before)", () => {
        const out = buildVerifyPayload(bi(kumaTest()), SHA);
        expect("volumes" in out).toBe(false);
        const withFalse = buildVerifyPayload(bi(kumaTest()), SHA, {volumeScan: false, volumeIndexes: new Set([1])});
        expect(JSON.stringify(withFalse)).toBe(JSON.stringify(out));
    });
    it("test plan with an unchecked volume archive and scan requested: volumes = its manifest index", () => {
        const i = bi(volumeOnly());
        const out = buildVerifyPayload(i, SHA, {volumeScan: true, volumeIndexes: allVolumes(i)});
        expect(out.checks).toEqual([]);
        expect(out.volumes).toEqual([...allVolumes(i)]);
        expect(validatePayload("restore_verify", out as never)).toBeNull();
    });
    it("a sqlite check and a volume archive of different artifacts are both sent", () => {
        const i = bi(kumaTest());
        const out = buildVerifyPayload(i, SHA, {volumeScan: true, volumeIndexes: allVolumes(i)});
        expect(out.checks).toHaveLength(1);
        expect(out.volumes).toHaveLength(1);
        expect(validatePayload("restore_verify", out as never)).toBeNull();
    });
    it("an artifact already covered by an engine check is NOT also sent as a volume", () => {
        const p = kumaTest();
        const vol = p.actions.find((a) => a.kind === "restore_volume")!;
        const covered = {...p, actions: p.actions.map((a) => (a.kind === "restore_sqlite_file" ? {...a, artifact_ids: vol.artifact_ids} : a))};
        expect(volumeScanCount(covered)).toBe(0);
        const i = bi(covered);
        const out = buildVerifyPayload(i, SHA, {volumeScan: true, volumeIndexes: allVolumes(i)});
        expect("volumes" in out).toBe(false);
    });
    it("purpose `restore` (not a test restore) with a restore_volume action: nothing to scan, count 0, and the verify payload is refused (mode_unsupported), never built with volumes", () => {
        const normal = planOf(planInput());
        expect(normal.purpose).toBe("restore");
        expect(normal.actions.some((a) => a.op !== "skip" && a.kind === "restore_volume")).toBe(true);
        expect(volumeScanArtifacts(normal)).toEqual([]);
        expect(volumeScanCount(normal)).toBe(0);
        const i = bi(normal);
        expect(() => buildVerifyPayload(i, SHA, {volumeScan: true, volumeIndexes: allVolumes(i)})).toThrowError(expect.objectContaining({code: "mode_unsupported"}));
    });
    it("a plan that is not a test restore is refused", () => {
        const normal = planOf(planInput());
        const i = bi(normal);
        expect(() => buildVerifyPayload(i, SHA, {volumeScan: true, volumeIndexes: allVolumes(i)})).toThrowError(expect.objectContaining({code: "mode_unsupported"}));
    });
    it("nothing to check and no scan requested is still mode_unsupported; scan requested for a volume-only plan builds", () => {
        const i = bi(volumeOnly());
        expect(() => buildVerifyPayload(i, SHA)).toThrowError(expect.objectContaining({code: "mode_unsupported"}));
        expect(() => buildVerifyPayload(i, SHA, {volumeScan: true, volumeIndexes: allVolumes(i)})).not.toThrow();
    });
    it("a volume action whose manifest artifact is not a volume (role mismatch) is manifest_mismatch, never sent", () => {
        const i = bi(volumeOnly());
        expect(() => buildVerifyPayload(i, SHA, {volumeScan: true, volumeIndexes: new Set()})).toThrow(BuildError);
        expect(() => buildVerifyPayload(i, SHA, {volumeScan: true})).toThrowError(expect.objectContaining({code: "manifest_mismatch"}));
    });
    it("an unmapped volume artifact is manifest_mismatch", () => {
        const i = {...bi(volumeOnly()), indexOf: new Map<string, number>()};
        expect(() => buildVerifyPayload(i, SHA, {volumeScan: true, volumeIndexes: new Set([0, 1])})).toThrowError(expect.objectContaining({code: "manifest_mismatch"}));
    });
    it("fixtures sanity: art() volume has the docker-volume engine the agent classifies as Volume", () => {
        expect(art(1, "volume:x", "volume", "docker-volume").engine).toBe("docker-volume");
    });
});
