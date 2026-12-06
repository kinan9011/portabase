import {describe, expect, it} from "vitest";
import {cleanInventory} from "@/fork/__tests__/w09-fixtures";
import {planInput, u} from "@/fork/__tests__/w16-fixtures";
import {validatePayload, PAYLOAD_SCHEMAS_FOR_TEST} from "@/fork/agent-channel/tasks";
import {HOST_FACTS_CAPABILITY, HOST_FACTS_TASK_TYPES, KNOWN_CAPABILITIES, PUBLIC_TASK_TYPES, TARGETED_TASK_TYPES, TASK_REQUIRES} from "@/fork/agent-channel/vocab";
import {hashPlan, planRestore} from "@/fork/restore/plan";
import {RestorePlanV1, type PlanInputV1} from "@/fork/restore/schema";
import {toRestorePlanView, type PlanRow} from "@/fork/restore/service";
import {buildHostFactsPayload} from "@/fork/restore-tasks/build";
import {HostFactsPayload, HostFactsResult, isImageRef} from "@/fork/restore-tasks/payload-schema";

/**
 * #141 (D10) dashboard half: the `restore_host_facts` contract (payload + closed result), the builder's filter, and what the PURE planner does with the facts.
 * The DB side (selection window, enrolment + payload_sha256 binding, pinning on the freshness re-check) is `integration/w141-host-facts.test.ts`.
 */
const ok = (r: unknown) => HostFactsResult.safeParse(r).success;
const res = (o: Record<string, unknown> = {}) => ({arch: "amd64", free_disk_bytes: 5_000, free_disk_reason: null, images: [{ref: "postgres:16", state: "present", platforms: ["amd64"]}], ...o});

describe("#141 vocabulary: a targeted, never public type with its exact signed requires", () => {
    it("requires exactly restore.target.v1 + restore.host-facts.v1, is targeted, not public, a known capability", () => {
        expect(HOST_FACTS_TASK_TYPES).toEqual(["restore_host_facts"]);
        expect(TASK_REQUIRES.restore_host_facts).toEqual(["restore.target.v1", "restore.host-facts.v1"]);
        expect(HOST_FACTS_CAPABILITY).toBe("restore.host-facts.v1");
        expect(TARGETED_TASK_TYPES).toContain("restore_host_facts");
        expect(PUBLIC_TASK_TYPES as readonly string[]).not.toContain("restore_host_facts");
        expect(KNOWN_CAPABILITIES).toContain("restore.host-facts.v1");
        expect(PAYLOAD_SCHEMAS_FOR_TEST.restore_host_facts).toBe(HostFactsPayload);
    });
});

describe("#141 image reference grammar (== the agent's is_image_ref)", () => {
    it.each([["postgres:16"], ["ghcr.io/org/app:1.2.3"], [`app@sha256:${"a".repeat(64)}`], ["a"], ["A_b-c.d/e:f"], ["a".repeat(512)], ["9x"]])("accepts %s", (r) => expect(isImageRef(r)).toBe(true));
    it.each([[""], ["a".repeat(513)], ["-a"], [".a"], ["_a"], ["/a"], [":a"], ["@a"], ["a b"], ["a..b"], ["a//b"], ["a?b"], ["a#b"], ["a%b"], ["äpp"], ["a\nb"], ["a\"b"], ["a;b"], ["a$b"], ["a\\b"]])("refuses %j", (r) => expect(isImageRef(r)).toBe(false));
});

describe("#141 payload: strict {v: 1, images} without a restore header", () => {
    const v = (p: unknown) => validatePayload("restore_host_facts", p as Record<string, unknown>);
    it("valid: empty, one, 64 distinct", () => {
        expect(v({v: 1, images: []})).toBeNull();
        expect(v({v: 1, images: ["postgres:16"]})).toBeNull();
        expect(v({v: 1, images: Array.from({length: 64}, (_, i) => `img${i}:1`)})).toBeNull();
    });
    it.each([
        ["unknown key", {v: 1, images: [], x: 1}], ["v 2", {v: 2, images: []}], ["v missing", {images: []}], ["v string", {v: "1", images: []}], ["images missing", {v: 1}],
        ["images string", {v: 1, images: "a"}], ["65 refs", {v: 1, images: Array.from({length: 65}, (_, i) => `img${i}:1`)}], ["duplicate", {v: 1, images: ["a:1", "a:1"]}],
        ["bad grammar", {v: 1, images: ["a b"]}], ["number ref", {v: 1, images: [7]}], ["restore header", {v: 1, images: [], restore_id: u(1)}],
    ])("refuses %s", (_n, p) => expect(v(p)).toBe("payload_invalid"));
});

describe("#141 builder: only refs the agent accepts, distinct, sorted, at most 64", () => {
    it("filters the grammar, dedupes, sorts", () => {
        expect(buildHostFactsPayload(["redis:7", "bad ref", "postgres:16", "redis:7", "", "a//b", "x".repeat(513)])).toEqual({v: 1, images: ["postgres:16", "redis:7"]});
    });
    it("caps at 64 and always satisfies its own schema", () => {
        const p = buildHostFactsPayload(Array.from({length: 100}, (_, i) => `img${String(i).padStart(3, "0")}:1`));
        expect(p.images).toHaveLength(64);
        expect(p.images[0]).toBe("img000:1");
        expect(HostFactsPayload.safeParse(p).success).toBe(true);
        expect(buildHostFactsPayload([])).toEqual({v: 1, images: []});
    });
});

describe("#141 result: closed shape, platforms only when present", () => {
    it("accepts the agent's documented results (happy, docker down, statvfs failed, nulls)", () => {
        expect(ok(res())).toBe(true);
        expect(ok(res({arch: "arm64"}))).toBe(true);
        expect(ok(res({arch: null}))).toBe(true);
        expect(ok(res({images: []}))).toBe(true);
        expect(ok(res({free_disk_bytes: null, free_disk_reason: "statvfs_failed"}))).toBe(true);
        expect(ok(res({images: [{ref: "a:1", state: "docker_unavailable", platforms: null}, {ref: "b:1", state: "absent", platforms: null}, {ref: "c:1", state: "platform_unknown", platforms: null}]}))).toBe(true);
        expect(ok(res({images: [{ref: "a:1", state: "present", platforms: ["riscv64"]}]}))).toBe(true);
        expect(ok(res({free_disk_bytes: 0}))).toBe(true);
    });
    it.each([
        ["unknown top key", res({x: 1})], ["missing arch", (({arch: _a, ...r}) => r)(res())], ["missing images", (({images: _i, ...r}) => r)(res())],
        ["arch x86_64 (Rust name)", res({arch: "x86_64"})], ["arch arm", res({arch: "arm"})], ["negative disk", res({free_disk_bytes: -1})], ["float disk", res({free_disk_bytes: 1.5})],
        ["disk string", res({free_disk_bytes: "5"})], ["unsafe int disk", res({free_disk_bytes: Number.MAX_SAFE_INTEGER + 2})],
        ["reason with bytes", res({free_disk_reason: "statvfs_failed"})], ["null bytes without reason", res({free_disk_bytes: null})], ["other reason", res({free_disk_bytes: null, free_disk_reason: "eperm"})],
        ["present without platforms", res({images: [{ref: "a:1", state: "present", platforms: null}]})], ["absent with platforms", res({images: [{ref: "a:1", state: "absent", platforms: ["amd64"]}]})],
        ["docker_unavailable with platforms", res({images: [{ref: "a:1", state: "docker_unavailable", platforms: ["amd64"]}]})],
        ["empty platforms", res({images: [{ref: "a:1", state: "present", platforms: []}]})], ["unknown platform", res({images: [{ref: "a:1", state: "present", platforms: ["mips"]}]})],
        ["dup platform", res({images: [{ref: "a:1", state: "present", platforms: ["amd64", "amd64"]}]})], ["bad state", res({images: [{ref: "a:1", state: "pulled", platforms: null}]})],
        ["image unknown key", res({images: [{ref: "a:1", state: "absent", platforms: null, digest: "x"}]})], ["bad ref", res({images: [{ref: "a b", state: "absent", platforms: null}]})],
        ["duplicate ref", res({images: [{ref: "a:1", state: "absent", platforms: null}, {ref: "a:1", state: "absent", platforms: null}]})],
        ["65 images", res({images: Array.from({length: 65}, (_, i) => ({ref: `i${i}:1`, state: "absent", platforms: null}))})], ["not an object", "x"], ["null", null],
    ])("refuses %s", (_n, r) => expect(ok(r)).toBe(false));
});

// ---- the pure planner -----------------------------------------------------------------------------------------------------------------
const REF = cleanInventory().services[0].image.ref;
const SRC = {task_id: u(9), checked_at: "2026-11-07T11:59:30.000Z"};
const withFacts = (f: Partial<PlanInputV1["target"]["facts"]>, src: PlanInputV1["target"]["host_facts"] | null = SRC) => planInput((i) => { Object.assign(i.target.facts, f); if (src) i.target.host_facts = src; });
const pre = (i: PlanInputV1, code: string) => planRestore(i).plan.preconditions.find((x) => x.code === code);

describe("#141 planner: facts in, honest preconditions out, the plan pins what it used", () => {
    it("no facts: exactly today's plan (no host_facts key, arch + disk deferred to the agent, same digest as an input without the key)", () => {
        const base = planInput();
        const r = planRestore(base);
        expect("host_facts" in r.plan.target).toBe(false);
        expect(pre(base, "arch_compat")).toMatchObject({state: "deferred", checked_by: "agent"});
        expect(pre(base, "free_disk")).toMatchObject({state: "deferred", checked_by: "agent"});
        expect(RestorePlanV1.parse(r.plan)).toEqual(r.plan);
    });
    it("arch match / mismatch / unknown platform", () => {
        expect(pre(withFacts({arch: "amd64", image_platforms: {[REF]: ["amd64"]}}), "arch_compat")).toMatchObject({state: "met", checked_by: "dashboard"});
        const bad = planRestore(withFacts({arch: "arm64", image_platforms: {[REF]: ["amd64"]}})).plan;
        expect(bad.blockers).toContain("arch_mismatch");
        expect(bad.preconditions.find((x) => x.code === "arch_compat")).toMatchObject({state: "unmet", reason: "arch_mismatch"});
        // an image that is not present (absent / unknown / docker down) is simply not in image_platforms: never met, never blocked
        expect(pre(withFacts({arch: "amd64", image_platforms: {}}), "arch_compat")).toMatchObject({state: "deferred", checked_by: "agent"});
        expect(pre(withFacts({arch: null, image_platforms: {[REF]: ["amd64"]}}), "arch_compat")).toMatchObject({state: "deferred"});
    });
    it("disk met / unmet / unknown (statvfs failed)", () => {
        expect(pre(withFacts({free_disk_bytes: 3300}), "free_disk")).toMatchObject({state: "met", checked_by: "dashboard"});
        const p = planRestore(withFacts({free_disk_bytes: 3299})).plan;
        expect(p.blockers).toContain("insufficient_disk");
        expect(pre(withFacts({free_disk_bytes: null}), "free_disk")).toMatchObject({state: "deferred", checked_by: "agent"});
    });
    it("the plan carries the facts it used (sorted images_present) and they are part of the plan hash", () => {
        const i = withFacts({arch: "amd64", free_disk_bytes: 9_999, image_platforms: {"zz:1": ["arm64"], [REF]: ["amd64"]}});
        const r = planRestore(i);
        expect(r.plan.target.host_facts).toEqual({...SRC, arch: "amd64", free_disk_bytes: 9_999, images_present: [{ref: REF, platforms: ["amd64"]}, {ref: "zz:1", platforms: ["arm64"]}].sort((a, b) => (a.ref < b.ref ? -1 : 1))});
        expect(r.planHash).toBe(hashPlan(r.plan));
        const other = planRestore(withFacts({arch: "amd64", free_disk_bytes: 10_000, image_platforms: {"zz:1": ["arm64"], [REF]: ["amd64"]}}));
        expect(other.planHash).not.toBe(r.planHash);
        expect(other.inputsDigest).not.toBe(r.inputsDigest);
        const otherTask = planRestore(withFacts({arch: "amd64", free_disk_bytes: 9_999, image_platforms: {"zz:1": ["arm64"], [REF]: ["amd64"]}}, {...SRC, task_id: u(10)}));
        expect(otherTask.inputsDigest).not.toBe(r.inputsDigest);
    });
    it("deterministic: the same input twice and a permuted image_platforms give the same hash", () => {
        const a = planRestore(withFacts({arch: "amd64", image_platforms: {[REF]: ["arm64", "amd64"], "b:1": ["amd64"]}}));
        const b = planRestore(withFacts({arch: "amd64", image_platforms: {"b:1": ["amd64"], [REF]: ["amd64", "arm64"]}}));
        expect(b.planHash).toBe(a.planHash);
        expect(planRestore(withFacts({arch: "amd64"})).planHash).toBe(planRestore(withFacts({arch: "amd64"})).planHash);
    });
});

describe("#141 plan view: the facts without the task id; the age relative to plan creation", () => {
    const row = (plan: RestorePlanV1, createdAt: string) => ({id: u(7), planHash: hashPlan(plan), createdAt: new Date(createdAt), expiresAt: new Date("2026-11-08T00:00:00Z"), approvals: []}) as unknown as PlanRow;
    it("maps arch / free / present images and the seconds before the plan was made; null without facts", () => {
        const plan = planRestore(withFacts({arch: "arm64", free_disk_bytes: 42, image_platforms: {[REF]: ["arm64"]}})).plan;
        const v = toRestorePlanView(row(plan, "2026-11-07T12:01:00.000Z"), plan, {fresh: true});
        expect(v.hostFacts).toEqual({checkedSecondsBefore: 90, arch: "arm64", freeDiskBytes: 42, imagesPresent: [{ref: REF, platforms: ["arm64"]}]});
        expect(JSON.stringify(v)).not.toContain(SRC.task_id);
        const none = planRestore(planInput()).plan;
        expect(toRestorePlanView(row(none, "2026-11-07T12:01:00.000Z"), none, {fresh: true}).hostFacts).toBeNull();
        // a clock skew where the answer looks newer than the plan never shows a negative age
        expect(toRestorePlanView(row(plan, "2026-11-07T11:00:00.000Z"), plan, {fresh: true}).hostFacts?.checkedSecondsBefore).toBe(0);
    });
});
