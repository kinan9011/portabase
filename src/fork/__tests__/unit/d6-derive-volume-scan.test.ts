import {describe, expect, it} from "vitest";
import {planRestore} from "@/fork/restore/plan";
import type {PlanInputV1, RestorePlanV1} from "@/fork/restore/schema";
import {checkVerify, deriveSteps, integrityViewOf, summarizeIntegrity, volumeFailureOf, type VolumeScanEntry} from "@/fork/restore-run/derive";
import {kumaInput, planInput, u} from "@/fork/__tests__/w16-fixtures";

const testEnv = [{id: u(70), name: "scratch", host_role: "test" as const, allowed_path_roots: [], facts_fresh: true}];
const toTest = (i: PlanInputV1) => { i.purpose = "test_restore"; i.target.environments = testEnv; };
const planOf = (input: PlanInputV1): RestorePlanV1 => planRestore(input).plan;
const volumeOnly = () => planOf(planInput((i) => { toTest(i); i.artifacts = i.artifacts.slice(0, 2); }));

const scan = (o: Partial<VolumeScanEntry> = {}): VolumeScanEntry => ({index: 1, status: "ok", sqlite_files: 2, checked: 2, skipped_count: 0, skipped: [], symlinks_ignored: 0, ...o} as VolumeScanEntry);
const okCheck = {index: 2, engine: "sqlite", status: "ok", files: 1};

describe("D6 integrity step derivation", () => {
    it("a test restore whose only data is a volume archive now gets an `integrity` step", () => {
        expect(deriveSteps(volumeOnly())).toEqual(["verify_manifest", "probe", "stage", "apply", "integrity"]);
    });
    it("files-only test plans and non-test plans still do not", () => {
        const filesOnly = planOf(planInput((i) => { toTest(i); i.artifacts = i.artifacts.slice(0, 1); }));
        expect(deriveSteps(filesOnly)).not.toContain("integrity");
        expect(deriveSteps(planOf(planInput((i) => { i.artifacts = i.artifacts.slice(0, 2); })))).not.toContain("integrity");
    });
    it("a sqlite plan keeps its integrity step (unchanged)", () => {
        expect(deriveSteps(planOf(kumaInput(toTest))).at(-1)).toBe("integrity");
    });
});

describe("D6 checkVerify with volume_scan", () => {
    it("today's contract is unchanged when no volume scan was requested", () => {
        expect(checkVerify({checks: [okCheck]}, 1)).toEqual({ok: true});
        expect(checkVerify({checks: [okCheck]}, 1, 0)).toEqual({ok: true});
    });
    it("volumes only: empty checks + a matching volume_scan is accepted", () => {
        expect(checkVerify({checks: [], volume_scan: [scan()]}, 0, 1)).toEqual({ok: true});
        expect(checkVerify({checks: [okCheck], volume_scan: [scan(), scan({index: 4, status: "no_sqlite", sqlite_files: 0, checked: 0, note: "no_sqlite_found"})]}, 1, 2)).toEqual({ok: true});
    });
    it("every status shape the agent can emit is accepted", () => {
        const skipped = scan({index: 5, status: "skipped", sqlite_files: 1, checked: 0, skipped_count: 1, skipped: [{path: "data/big.db", reason: "file_too_large"}]});
        expect(checkVerify({checks: [], volume_scan: [skipped]}, 0, 1)).toEqual({ok: true});
        expect(checkVerify({checks: [], volume_scan: [scan({status: "ok", sqlite_files: 3, checked: 2, skipped_count: 1, skipped: [{path: "a", reason: "too_many_files"}], symlinks_ignored: 4})]}, 0, 1)).toEqual({ok: true});
    });
    const bad = (r: unknown, vols = 1, checks = 0) => expect(checkVerify(r, checks, vols)).toEqual({ok: false, code: "integrity_failed"});
    it("requested but missing, wrong length, duplicate index: rejected", () => {
        bad({checks: []});
        bad({checks: [], volume_scan: []});
        bad({checks: [], volume_scan: [scan(), scan({index: 9})]});
        bad({checks: [], volume_scan: [scan(), scan()]}, 2);
        bad({checks: [], volume_scan: [scan(), scan(), scan({index: 9})]}, 2); // more entries than asked, even with enough distinct indexes
    });
    it("volume_scan present although none was requested: rejected", () => bad({checks: [okCheck], volume_scan: [scan()]}, 0, 1));
    it("wrong shapes: bad status, negative / fractional / huge numbers, unknown reason, wrong note, extra-long skipped list, non-array", () => {
        bad({checks: [], volume_scan: [scan({status: "passed" as never})]});
        bad({checks: [], volume_scan: [scan({checked: -1})]});
        bad({checks: [], volume_scan: [scan({sqlite_files: 1.5, checked: 1.5})]});
        bad({checks: [], volume_scan: [scan({index: 2000})]});
        bad({checks: [], volume_scan: [scan({status: "skipped", sqlite_files: 1, checked: 0, skipped_count: 1, skipped: [{path: "x", reason: "because" as never}]})]});
        bad({checks: [], volume_scan: [scan({status: "no_sqlite", sqlite_files: 0, checked: 0, note: "something" as never})]});
        bad({checks: [], volume_scan: [scan({status: "skipped", sqlite_files: 40, checked: 0, skipped_count: 40, skipped: Array.from({length: 33}, () => ({path: "x", reason: "too_many_files" as const}))})]});
        bad({checks: [], volume_scan: "ok"});
        bad({checks: [], volume_scan: [null]});
    });
    it("inconsistent statuses are rejected: ok without a checked file, no_sqlite with files, skipped with a checked file, files != checked + skipped", () => {
        bad({checks: [], volume_scan: [scan({status: "ok", checked: 0, sqlite_files: 0})]});
        bad({checks: [], volume_scan: [scan({status: "no_sqlite", sqlite_files: 1, checked: 0})]});
        bad({checks: [], volume_scan: [scan({status: "skipped", sqlite_files: 2, checked: 1, skipped_count: 1, skipped: [{path: "a", reason: "too_many_files"}]})]});
        bad({checks: [], volume_scan: [scan({sqlite_files: 5, checked: 2, skipped_count: 0})]});
    });
    it("the ordinary check rule still applies next to a volume scan: a failed or missing check fails the step", () => {
        bad({checks: [], volume_scan: [scan()]}, 1, 1);
        bad({checks: [{...okCheck, status: "failed"}], volume_scan: [scan()]}, 1, 1);
    });
});

describe("D6 volumeFailureOf (agent's `integrity_failed` / `sqlite_volume` result)", () => {
    it("returns the bounded path of a sqlite_volume failure", () => {
        expect(volumeFailureOf({detail: "sqlite_volume", artifact: 3, path: "data/kuma.db", reason: "integrity_failed"})).toEqual({path: "data/kuma.db"});
    });
    it("any other detail, a missing or non-string path, or junk yields null", () => {
        for (const r of [{detail: "sqlite", path: "x"}, {detail: "sqlite_volume"}, {detail: "sqlite_volume", path: 7}, null, "x", []]) expect(volumeFailureOf(r)).toBeNull();
    });
    it("path is untrusted: control and format characters are replaced, length cut to 100 characters", () => {
        const f = volumeFailureOf({detail: "sqlite_volume", path: `a\u0000b\u001b[31m‮evil\n${"é".repeat(500)}`})!;
        expect([...f.path].length).toBeLessThanOrEqual(100);
        expect([...f.path].some((c) => c.charCodeAt(0) < 32 || c === "‮")).toBe(false);
        expect(f.path.startsWith("a?b?[31m?evil?")).toBe(true);
    });
});

describe("D6 stored integrity summary (jsonb, ≤ 1024 bytes, counts and bounded paths only)", () => {
    const counts = {checked: 1, notSupported: 2};
    it("no volume scan involved: exactly today's shape", () => {
        expect(summarizeIntegrity(counts, null, 0)).toEqual({checked: 1, failed: 0, not_supported: 2});
    });
    it("volume archives aggregated: files ok, archives without sqlite, skipped, listed skips", () => {
        const s = summarizeIntegrity(counts, [scan({sqlite_files: 3, checked: 3}), scan({index: 2, status: "no_sqlite", sqlite_files: 0, checked: 0}),
            scan({index: 3, status: "skipped", sqlite_files: 1, checked: 0, skipped_count: 1, skipped: [{path: "x/y.db", reason: "archive_budget"}]})], 0);
        expect(s.volumes).toEqual({archives: 3, files_ok: 3, no_sqlite: 1, skipped_count: 1, skipped: [{path: "x/y.db", reason: "archive_budget"}]});
    });
    it("scan unavailable (old agent): only the number of volume archives", () => {
        expect(summarizeIntegrity({checked: 0, notSupported: 0}, null, 2)).toEqual({checked: 0, failed: 0, not_supported: 0, volumes_unavailable: 2});
    });
    it("stays ≤ 1000 bytes with 100 archives × 32 skipped × 256-char 4-byte paths, and still parses back", () => {
        const long = "😀".repeat(256);
        const many = Array.from({length: 100}, (_, n) => scan({index: n, status: "skipped", sqlite_files: 32, checked: 0, skipped_count: 32, skipped: Array.from({length: 32}, () => ({path: long, reason: "too_many_files" as const}))}));
        const s = summarizeIntegrity({checked: 0, notSupported: 0}, many, 0);
        expect(Buffer.byteLength(JSON.stringify(s), "utf8")).toBeLessThanOrEqual(1000);
        expect(s.volumes?.skipped_count).toBe(3200);
        expect(integrityViewOf(s)?.volumes?.skippedCount).toBe(3200);
    });
    it("integrityViewOf: old rows and new rows, camelCase, hostile stored values refused", () => {
        expect(integrityViewOf({checked: 1, failed: 0, not_supported: 0})).toEqual({checked: 1, failed: 0, notSupported: 0});
        expect(integrityViewOf({volume_scan_requested: true})).toBeNull(); // the in-flight marker is not a result
        expect(integrityViewOf(null)).toBeNull();
        expect(integrityViewOf({checked: 0, failed: 1, not_supported: 0, volume_failure: {path: "data/kuma.db"}})).toEqual({checked: 0, failed: 1, notSupported: 0, volumeFailure: {path: "data/kuma.db"}});
        expect(integrityViewOf({checked: 0, failed: 0, not_supported: 0, volumes_unavailable: 2})).toEqual({checked: 0, failed: 0, notSupported: 0, volumesUnavailable: 2});
        expect(integrityViewOf({checked: 1, failed: 0, not_supported: 0, volumes: {archives: 1, files_ok: 1, no_sqlite: 0, skipped_count: 0, skipped: [{path: "p", reason: "nope"}]}})).toBeNull();
        const v = integrityViewOf({checked: 0, failed: 1, not_supported: 0, volume_failure: {path: "a‮b"}});
        expect(v?.volumeFailure?.path).toBe("a?b");
    });
});
