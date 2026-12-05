import {randomUUID} from "node:crypto";
import {describe, expect, it} from "vitest";
import {PAYLOAD_SCHEMAS_FOR_TEST, validatePayload} from "@/fork/agent-channel/tasks";
import {CAPABILITY_RE, KNOWN_CAPABILITIES, SETTLE_PROBE_CAPABILITY, TARGETED_TASK_TYPES, TASK_REQUIRES, TASK_TYPES} from "@/fork/agent-channel/vocab";
import {planRestore} from "@/fork/restore/plan";
import type {RestorePlanV1} from "@/fork/restore/schema";
import {buildSettlePayload, BuildError, type BuildInput} from "@/fork/restore-tasks/build";
import {SettleProbePayload, SettleProbeResult, settleAllUp, settleProbeOf} from "@/fork/restore-tasks/payload-schema";
import {deriveSteps} from "@/fork/restore-run/derive";
import {STEP_TASK_TYPE, VERIFICATIONS, JOURNAL_STEPS, RESTORE_STEPS} from "@/fork/restore-run/vocab";
import {RestoreRunView, toRestoreRunView, type JournalView, type RunRow} from "@/fork/restore-run/view";
import {kumaInput, planInput} from "@/fork/__tests__/w16-fixtures";
import {HEADLINE, SETTLE, SETTLE_HEALTH, SETTLE_STATE, STEP_TEXT} from "@/fork/ui/recovery/labels";

const planOf = (mut?: Parameters<typeof planInput>[0]): RestorePlanV1 => planRestore(planInput(mut)).plan;
const HEX = (c: string) => c.repeat(64);
const header = {v: 1, restore_id: randomUUID(), plan_id: randomUUID(), plan_hash: HEX("a"), stack_id: randomUUID(), rp_id: randomUUID(), purpose: "restore", mode: "selective", host_role: "test", approvals: [], workspace: "/srv/restore/app", project: "app"};
const payload = (o: Record<string, unknown> = {}): Record<string, unknown> => ({...header, ...o});
const without = (o: Record<string, unknown>, k: string): Record<string, unknown> => { const c = {...o}; delete c[k]; return c; };
const svc = (o: Record<string, unknown> = {}) => ({service: "web", replica: 1, state: "running", health: "healthy", restart_count: 0, exit_code: null, ...o});
const result = (o: Record<string, unknown> = {}): Record<string, unknown> => ({project: "app", settle_seconds: 30, services: [svc(), svc({service: "db", health: "none"})], missing: [], ignored: 0, truncated: false, all_up: true, ...o});

describe("#149 vocabulary (the agent mirrors these exactly)", () => {
    it("the type is signed with the agent's exact requires set and is TARGETED, right after restore_verify (the agent compares the list in order)", () => {
        expect(TASK_REQUIRES.restore_settle_probe).toEqual(["restore.target.v1", "compose.render.v1", "restore.settle-probe.v1"]);
        expect(TASK_TYPES).toContain("restore_settle_probe");
        const t = [...TARGETED_TASK_TYPES];
        expect(t[t.indexOf("restore_verify") + 1]).toBe("restore_settle_probe");
    });
    it("the capability string matches the capability grammar and is a known capability", () => {
        expect(SETTLE_PROBE_CAPABILITY).toBe("restore.settle-probe.v1");
        expect(CAPABILITY_RE.test(SETTLE_PROBE_CAPABILITY)).toBe(true);
        expect(KNOWN_CAPABILITIES).toContain(SETTLE_PROBE_CAPABILITY);
    });
    it("run vocabulary: step, journal step, task type and verification value exist; the step label never claims a test", () => {
        expect(RESTORE_STEPS).toContain("settle_probe");
        expect(JOURNAL_STEPS).toContain("settle_probe");
        expect(STEP_TASK_TYPE.settle_probe).toBe("restore_settle_probe");
        expect(VERIFICATIONS).toContain("verified_by_probe");
        expect(PAYLOAD_SCHEMAS_FOR_TEST.restore_settle_probe).toBe(SettleProbePayload);
    });
});

describe("#149 payload schema (strict; same matrix the shared vectors carry)", () => {
    const ok = (o: Record<string, unknown> = {}) => validatePayload("restore_settle_probe", payload(o)) === null;
    it("accepts the minimal and the full body; both optional keys may be absent", () => {
        expect(ok()).toBe(true);
        expect(ok({settle_seconds: 0})).toBe(true);
        expect(ok({settle_seconds: 120, expected_services: ["web", "db"]})).toBe(true);
    });
    it("settle_seconds: integer 0..=120 only", () => {
        for (const v of [-1, 121, 1.5, "5", null, Number.NaN]) expect(ok({settle_seconds: v}), String(v)).toBe(false);
    });
    it("expected_services: at most 64 DISTINCT names of the service grammar", () => {
        const names = (n: number) => Array.from({length: n}, (_, i) => `s${i}`);
        expect(ok({expected_services: names(64)})).toBe(true);
        expect(ok({expected_services: names(65)})).toBe(false);
        expect(ok({expected_services: ["web", "web"]})).toBe(false);
        for (const bad of ["a b", "-x", "", "a/b", "é", "a".repeat(129), "a\nb"]) expect(ok({expected_services: [bad]}), JSON.stringify(bad)).toBe(false);
        expect(ok({expected_services: ["a".repeat(128)]})).toBe(true);
        expect(ok({expected_services: "web"})).toBe(false);
    });
    it("unknown keys and a missing or wrong header key are refused", () => {
        expect(ok({extra: 1})).toBe(false);
        for (const k of Object.keys(header)) expect(validatePayload("restore_settle_probe", without(payload(), k)), `missing ${k}`).not.toBeNull();
        expect(ok({mode: "existing_stack"})).toBe(false);
    });
    it("a path, command or container id has no key to travel in", () => {
        for (const k of ["path", "command", "container_id", "docker_args", "compose"]) expect(ok({[k]: "x"}), k).toBe(false);
    });
});

describe("#149 result schema (a closed shape; every key required)", () => {
    const good = (o: Record<string, unknown> = {}) => SettleProbeResult.safeParse(result(o)).success;
    it("accepts a full result and every state / health value", () => {
        expect(good()).toBe(true);
        for (const state of ["running", "restarting", "paused", "created", "exited", "dead", "removing"]) expect(good({services: [svc({state})]}), state).toBe(true);
        for (const health of ["none", "starting", "healthy", "unhealthy"]) expect(good({services: [svc({health})]}), health).toBe(true);
        expect(good({services: [svc({state: "exited", exit_code: 137})]})).toBe(true);
    });
    it("refuses bad enums, bounds, unknown keys and missing keys", () => {
        for (const state of ["up", "Running", "", "unknown"]) expect(good({services: [svc({state})]}), state).toBe(false);
        for (const health of ["ok", "Healthy", "", "unknown"]) expect(good({services: [svc({health})]}), health).toBe(false);
        expect(good({settle_seconds: 121})).toBe(false);
        expect(good({services: [svc({replica: 1000})]})).toBe(false);
        expect(good({services: [svc({restart_count: 1_000_001})]})).toBe(false);
        expect(good({services: [svc({restart_count: -1})]})).toBe(false);
        expect(good({services: [svc({exit_code: "1"})]})).toBe(false);
        expect(good({services: [svc({container_id: "abc"})]})).toBe(false);
        expect(good({extra: 1})).toBe(false);
        expect(good({ignored: -1})).toBe(false);
        expect(good({project: "Bad Project"})).toBe(false);
        for (const k of Object.keys(result())) expect(SettleProbeResult.safeParse(without(result(), k)).success, `missing ${k}`).toBe(false);
    });
    it("64 services pass, 65 do not; missing names are distinct and at most 64", () => {
        const many = (n: number) => Array.from({length: n}, (_, i) => svc({service: `s${i}`}));
        expect(good({services: many(64)})).toBe(true);
        expect(good({services: many(65)})).toBe(false);
        expect(good({missing: ["a", "a"]})).toBe(false);
        expect(good({missing: Array.from({length: 65}, (_, i) => `m${i}`)})).toBe(false);
    });
    it("settleProbeOf: the same check, null for anything malformed", () => {
        expect(settleProbeOf(result())).not.toBeNull();
        expect(settleProbeOf({reason: "restore_failed"})).toBeNull();
        expect(settleProbeOf(null)).toBeNull();
    });
});

describe("#149 deriveSteps: the probe step exists only when the caller says the agent can do it", () => {
    it("with the option: settle_probe is the LAST step after check_services; without it the list is byte-identical to before", () => {
        const p = planOf();
        const base = ["verify_manifest", "probe", "stage", "apply", "render", "restore_db", "compose_up", "check_services"];
        expect(deriveSteps(p)).toEqual(base);
        expect(deriveSteps(p, {})).toEqual(base);
        expect(deriveSteps(p, {settleProbe: false})).toEqual(base);
        expect(deriveSteps(p, {settleProbe: true})).toEqual([...base, "settle_probe"]);
    });
    it("a plan without compose (selective / data only) never gets the probe step, even when asked", () => {
        const p = planOf((i) => { i.mode = "selective"; i.mappings.select = ["dir:/srv/app", "volume:app_data"]; });
        expect(deriveSteps(p, {settleProbe: true})).toEqual(["verify_manifest", "probe", "stage", "apply"]);
    });
    it("a test restore (no compose) never gets it either", () => {
        const p = planRestore(kumaInput()).plan;
        const withProbe = deriveSteps(p, {settleProbe: true});
        if (!withProbe.includes("check_services")) expect(withProbe).not.toContain("settle_probe");
        expect(new Set(withProbe).size).toBe(withProbe.length);
    });
});

describe("#149 builder", () => {
    const bi = (plan: RestorePlanV1): BuildInput => ({restoreId: header.restore_id, planId: header.plan_id, planHash: HEX("a"), plan, approvals: [], indexOf: new Map()});
    it("header + body; optional keys stay absent unless given; the result passes the strict schema", () => {
        const p = planOf();
        const a = buildSettlePayload(bi(p), {settleSeconds: 30});
        expect(Object.keys(a)).not.toContain("expected_services");
        expect(a.settle_seconds).toBe(30);
        const b = buildSettlePayload(bi(p), {settleSeconds: 0, expectedServices: ["web", "db"]});
        expect(b.expected_services).toEqual(["web", "db"]);
        expect(SettleProbePayload.safeParse(b).success).toBe(true);
        expect(buildSettlePayload(bi(p), {settleSeconds: 5, expectedServices: []})).not.toHaveProperty("expected_services");
    });
    it("a plan without compose_up is refused (mode_unsupported), like compose_up itself", () => {
        const p = planOf((i) => { i.mode = "selective"; i.mappings.select = ["dir:/srv/app", "volume:app_data"]; });
        expect(() => buildSettlePayload(bi(p), {settleSeconds: 1})).toThrow(BuildError);
    });
});

describe("#149 settleAllUp: the dashboard repeats the rule and never trusts the agent's flag alone", () => {
    const up = (o: Record<string, unknown> = {}, expected: string[] | null = null, project = "app") => settleAllUp(result(o), project, expected);
    it("true only for the all-up shape", () => {
        expect(up()).toBe(true);
        expect(up({}, ["web", "db"])).toBe(true);
        expect(up({services: [svc({health: "none"})]})).toBe(true);
    });
    it("every non-all-up outcome is false", () => {
        expect(up({all_up: false})).toBe(false);
        expect(up({services: [svc({health: "unhealthy"})]})).toBe(false);
        expect(up({services: [svc({health: "starting"})]})).toBe(false);
        for (const state of ["restarting", "paused", "created", "exited", "dead", "removing"]) expect(up({services: [svc({state})]}), state).toBe(false);
        expect(up({missing: ["worker"]})).toBe(false);
        expect(up({ignored: 1})).toBe(false);
        expect(up({truncated: true})).toBe(false);
        expect(up({services: []})).toBe(false);
    });
    it("an agent that says all_up:true while the details contradict it does NOT confirm", () => {
        expect(up({all_up: true, services: [svc({state: "exited", exit_code: 1})]})).toBe(false);
        expect(up({all_up: true, services: [svc({health: "unhealthy"})]})).toBe(false);
        expect(up({all_up: true, ignored: 3})).toBe(false);
    });
    it("another project, an expected service that is absent, and malformed results do not confirm", () => {
        expect(up({}, null, "other")).toBe(false);
        expect(up({}, ["web", "worker"])).toBe(false);
        expect(settleAllUp({all_up: true}, "app", null)).toBe(false);
        expect(settleAllUp(null, "app", null)).toBe(false);
        expect(settleAllUp({...result(), extra: 1}, "app", null)).toBe(false);
    });
});

describe("#149 run view", () => {
    const T = new Date();
    const run = (over: Partial<RunRow> = {}): RunRow => ({
        id: randomUUID(), organizationId: randomUUID(), stackId: randomUUID(), planId: randomUUID(), planHash: "a".repeat(64), rpId: randomUUID(), rpSequence: 3, targetAgentId: randomUUID(), targetAgentName: "restore-host",
        purpose: "restore", mode: "new_stack", state: "succeeded", reason: null, failedStep: null, verification: "started",
        steps: [{name: "compose_up", status: "done", attempts: 1, errors: 0}, {name: "check_services", status: "done", attempts: 1, errors: 0}, {name: "settle_probe", status: "done", attempts: 1, errors: 0}],
        confirmation: "not_required", acceptMissingInputs: false, policyApproval: null, policyApprovalSha256: null, policyApprovedBy: null, policyApprovedAt: null, services: [{service: "web", state: "running"}],
        trigger: "manual", scheduledFor: null, integrity: null, wipeState: null, wipeReason: null, wipeStartedAt: null, wipeFinishedAt: null, wipeBy: null,
        cancelRequestedAt: null, cancelRequestedBy: null, startedBy: "u", createdAt: T, deadlineAt: T, finishedAt: T, updatedAt: T, ...over,
    });
    const J = (status: string | null, probe: ReturnType<typeof settleProbeOf> | undefined, reason: string | null = null): JournalView => ({step: "settle_probe", attempt: 1, status, reason, attempts: 1, ...(probe !== undefined ? {probe} : {})});
    const EXTRA = {awaiting: null, overrides: {applicable: true, missingRequired: 0, frozen: false}, targetProject: "app" as string | null};
    const view = (r: RunRow, j: JournalView[]) => toRestoreRunView(r, j, EXTRA);

    it("a run without the probe step has settleProbe null (older agent): nothing new shows", () => {
        const r = run({steps: [{name: "compose_up", status: "done", attempts: 1, errors: 0}]});
        expect(view(r, []).settleProbe).toBeNull();
    });
    it("confirmed exactly when verification is verified_by_probe; carries the findings and the seconds the agent reported", () => {
        const v = view(run({verification: "verified_by_probe"}), [J("succeeded", settleProbeOf(result({settle_seconds: 45})))]);
        expect(RestoreRunView.safeParse(v).success).toBe(true);
        expect(v.settleProbe).toMatchObject({status: "confirmed", settleSeconds: 45, hasResult: true, reason: null, truncated: false, ignored: 0, missing: []});
        expect(v.settleProbe?.services).toEqual([{service: "web", replica: 1, state: "running", health: "healthy", restartCount: 0, exitCode: null}, {service: "db", replica: 1, state: "running", health: "none", restartCount: 0, exitCode: null}]);
    });
    it("unhealthy / exited / missing findings stay visible and the status is not_confirmed (verification stays started)", () => {
        const r = result({all_up: false, services: [svc({health: "unhealthy"}), svc({service: "job", state: "exited", exit_code: 3, health: "none", restart_count: 2})], missing: ["worker"], ignored: 1, truncated: true});
        const v = view(run(), [J("succeeded", settleProbeOf(r))]);
        expect(v.settleProbe).toMatchObject({status: "not_confirmed", missing: ["worker"], ignored: 1, truncated: true, hasResult: true});
        expect(v.settleProbe?.services[1]).toMatchObject({service: "job", state: "exited", exitCode: 3, restartCount: 2});
    });
    it("a failed probe task: no result, the closed agent code, run stays succeeded", () => {
        const v = view(run(), [J("failed", undefined, "restore_failed")]);
        expect(v.state).toBe("succeeded");
        expect(v.settleProbe).toMatchObject({status: "not_confirmed", hasResult: false, reason: "restore_failed", services: []});
    });
    it("no journal row at all (enqueue refused, deadline): not_confirmed without a result", () => {
        expect(view(run(), []).settleProbe).toMatchObject({status: "not_confirmed", hasResult: false, reason: null});
    });
    it("in flight: pending; a failed / cancelled run that never reached the probe: null", () => {
        const pending = run({state: "running", finishedAt: null, verification: null, steps: [{name: "check_services", status: "done", attempts: 1, errors: 0}, {name: "settle_probe", status: "running", attempts: 1, errors: 0}]});
        expect(view(pending, [J("running", undefined)]).settleProbe).toMatchObject({status: "pending", services: []});
        const failed = run({state: "failed", reason: "compose_failed", verification: null, steps: [{name: "compose_up", status: "failed", attempts: 1, errors: 0, code: "compose_failed"}, {name: "settle_probe", status: "failed", attempts: 0, errors: 0}]});
        expect(view(failed, []).settleProbe).toBeNull();
    });
    it("the view never carries the raw agent result: only the allow-listed keys", () => {
        const v = view(run(), [J("succeeded", settleProbeOf(result()))]);
        const keys: string[] = [];
        const walk = (x: unknown) => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === "object") for (const [k, y] of Object.entries(x)) { keys.push(k); walk(y); } };
        walk(v.settleProbe);
        expect(new Set(keys)).toEqual(new Set(["status", "settleSeconds", "services", "service", "replica", "state", "health", "restartCount", "exitCode", "missing", "ignored", "truncated", "reason", "hasResult"]));
    });
});

describe("#149 wording stays honest", () => {
    const all = () => [HEADLINE.verified_by_probe(30).text, SETTLE.heading, SETTLE.pending, SETTLE.confirmed(30), SETTLE.notConfirmed(30), SETTLE.noResult, SETTLE.missing("a"), SETTLE.ignored(2), SETTLE.truncated, SETTLE.emptyList,
        SETTLE.replica(2), SETTLE.restarts(1), SETTLE.exitCode(1), STEP_TEXT.settle_probe, ...Object.values(SETTLE_STATE).map((s) => s.label), ...Object.values(SETTLE_HEALTH)];
    it("never says tested, restore-tested, data verified or verified data", () => {
        for (const t of all()) expect(t, t).not.toMatch(/restore[- ]tested|\btested\b|data (is |was )?verified|verified data|data (is |was )?correct/i);
    });
    it("the confirmed wording says containers, the seconds, and that the data is not checked", () => {
        expect(HEADLINE.verified_by_probe(30).text).toBe("Restore finished — the app was started. Containers were up and healthy 30 seconds after start. This does not check the restored data.");
        expect(SETTLE.confirmed(30)).toBe("Containers were up and healthy 30 seconds after start. This does not check the restored data.");
        expect(HEADLINE.verified_by_probe(30).tone).toBe("success");
    });
    it("the guard exemption covers exactly the two mandated confirmation strings: no other label says healthy", () => {
        expect(all().filter((t) => /\bhealthy\b/i.test(t))).toEqual([HEADLINE.verified_by_probe(30).text, SETTLE.confirmed(30)]);
    });
    it("a failed probe is described as 'could not confirm' with the restore itself finished", () => {
        expect(SETTLE.notConfirmed(30)).toMatch(/could not confirm/);
        expect(SETTLE.noResult).toMatch(/only reported as started/);
    });
});
