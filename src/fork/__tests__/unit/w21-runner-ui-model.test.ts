import {readFileSync} from "node:fs";
import path from "node:path";
import {describe, expect, it} from "vitest";
import {evaluateProbe, type RunnerIsolation, type UnknownReason} from "@/fork/runner/evaluate";
import {parseAdminTargets, targetsSha} from "@/fork/runner/targets";
import {REFUSAL_CODES, TARGET_CLASSES} from "@/fork/runner/vocab";
import {deriveRunnerState, RUNNER_UI_MAX_AGE_MS, toRunnerRow, type RunnerEligibility, type RunnerUiState} from "@/fork/runner/view-model";
import {RUNNER, RUNNER_ERRORS, stateText} from "@/fork/ui/runner/labels";
import {checkTargets, EMPTY_DRAFT, type TargetDraft} from "@/fork/ui/runner/targets-form";

const ROOT = path.resolve(__dirname, "../../../..");
const NOW = new Date("2026-12-05T12:00:00.000Z");
const T0 = new Date("2026-12-05T10:00:00.000Z");
const ID = "11111111-1111-4111-8111-111111111111";

describe("deriveRunnerState: exhaustive table", () => {
    const UNKNOWN: Record<UnknownReason, RunnerUiState["kind"]> = {
        never_probed: "unchecked", probe_pending: "checking", probe_failed: "check_failed", inconclusive: "check_failed", result_invalid: "check_failed",
        stale: "out_of_date", targets_changed: "out_of_date", not_a_runner: "not_runner", not_attested: "awaiting_role",
    };
    for (const [reason, kind] of Object.entries(UNKNOWN)) {
        it(`eligible + unknown(${reason}) → ${kind}`, () => {
            expect(deriveRunnerState({designated: true, eligibility: "ok", isolation: {state: "unknown", reason: reason as UnknownReason}}).kind).toBe(kind);
        });
    }
    it("not designated → not_runner, whatever else is reported", () => {
        expect(deriveRunnerState({designated: false, eligibility: "not_a_runner", isolation: null})).toEqual({kind: "not_runner"});
        expect(deriveRunnerState({designated: false, eligibility: "ok", isolation: {state: "isolated", probedAt: T0, targetCount: 3}})).toEqual({kind: "not_runner"});
    });
    it("designated, role not reported yet → awaiting_role", () => {
        expect(deriveRunnerState({designated: true, eligibility: "not_attested", isolation: {state: "unknown", reason: "not_attested"}})).toEqual({kind: "awaiting_role"});
    });
    it.each(["not_enrolled", "agent_disabled", "agent_mapped_to_environment", "agent_has_databases"] as const)("designated but %s → ineligible with that reason", (reason) => {
        expect(deriveRunnerState({designated: true, eligibility: reason, isolation: {state: "unknown", reason: "not_a_runner"}})).toEqual({kind: "ineligible", reason});
    });
    it("isolated → count and time; not_isolated → deduplicated, sorted classes, no label or host", () => {
        expect(deriveRunnerState({designated: true, eligibility: "ok", isolation: {state: "isolated", probedAt: T0, targetCount: 7}})).toEqual({kind: "isolated", probedAt: T0.toISOString(), unreachableCount: 7});
        const iso: RunnerIsolation = {state: "not_isolated", probedAt: T0, reachable: [
            {id: "t01", class: "smtp", label: "Prod SMTP"}, {id: "t02", class: "database", label: "Prod DB"}, {id: "t03", class: "smtp", label: "Other SMTP"},
        ]};
        const s = deriveRunnerState({designated: true, eligibility: "ok", isolation: iso});
        expect(s).toEqual({kind: "not_isolated", probedAt: T0.toISOString(), reachedClasses: ["database", "smtp"]});
        expect(JSON.stringify(s)).not.toMatch(/Prod|t0\d/);
        expect(deriveRunnerState({designated: true, eligibility: "ok", isolation: {state: "not_isolated", probedAt: null, reachable: iso.reachable}})).toMatchObject({probedAt: null});
    });
    it("the freshness window is the 24 h the mirror gate uses", () => {
        expect(RUNNER_UI_MAX_AGE_MS).toBe(24 * 3600e3);
    });
});

describe("boundaries through the real evaluator", () => {
    const TARGETS = [{id: "t01", kind: "dns_name" as const, host: "example.com", class: "dns" as const, label: "DNS canary"}];
    const sha = "a".repeat(64);
    const probeId = "22222222-2222-4222-8222-222222222222";
    const run = (o: {finishedAt: Date; status?: string; configSha?: string}) => {
        const result = {v: 1, probe_id: probeId, targets_sha256: targetsSha(TARGETS), self_dns: "ok", results: [{id: "t01", outcome: "blocked"}], wiped: {containers: 0, networks: 0}};
        const iso = evaluateProbe({
            eligibility: {ok: true}, last: {taskId: "task", probeId, targets: TARGETS, configSha256: sha},
            task: {id: "task", status: o.status ?? "succeeded", result, finishedAt: o.finishedAt}, expectedConfigSha: o.configSha ?? sha, now: NOW, maxAgeMs: RUNNER_UI_MAX_AGE_MS,
        });
        return deriveRunnerState({designated: true, eligibility: "ok", isolation: iso});
    };
    it("a check exactly at the window edge is still isolated; 1 ms older is out of date", () => {
        expect(run({finishedAt: new Date(NOW.getTime() - RUNNER_UI_MAX_AGE_MS)}).kind).toBe("isolated");
        expect(run({finishedAt: new Date(NOW.getTime() - RUNNER_UI_MAX_AGE_MS - 1)})).toEqual({kind: "out_of_date", reason: "stale"});
    });
    it("changed targets are out of date, a pending task is checking, a failed task is check_failed", () => {
        expect(run({finishedAt: T0, configSha: "b".repeat(64)})).toEqual({kind: "out_of_date", reason: "targets_changed"});
        expect(run({finishedAt: T0, status: "running"}).kind).toBe("checking");
        expect(run({finishedAt: T0, status: "failed"}).kind).toBe("check_failed");
    });
});

describe("toRunnerRow: strict DTO", () => {
    const DB_ROW = {
        agentId: ID, name: "runner-1", enrolled: true, designatedAt: T0, probeTargets: [{kind: "tcp", host: "10.0.0.5", port: 25, class: "smtp", label: "Prod SMTP"}],
        eligibility: "ok" as RunnerEligibility, isolation: {state: "isolated", probedAt: T0, targetCount: 4} as RunnerIsolation,
        // columns that must never reach the DTO even if a caller spreads a whole DB row into the input
        credentialHash: "CANARY-credhash", prevCredentialHash: "CANARY-prev", pendingCredentialHash: "CANARY-pending", taskKeyEnc: "CANARY-taskkey", envelopeText: "CANARY-envelope",
        signature: "CANARY-signature", payloadEnc: "CANARY-payload", result: {secret: "CANARY-result"}, lastProbeTargets: {probeId: "CANARY-probe", targets: [{host: "CANARY-resolved-ip"}]}, lastProbeConfigSha256: "CANARY-sha",
    };
    it("contains only the named fields; no key, token, envelope, payload, result or resolved target leaks", () => {
        const row = toRunnerRow(DB_ROW);
        const json = JSON.stringify(row);
        expect(json).not.toContain("CANARY");
        expect(json).not.toMatch(/credential|taskKey|envelope|signature|payload|lastProbe|sneaky/i);
        expect(Object.keys(row).sort()).toEqual(["adminTargetCount", "agentId", "designated", "designatedAt", "enrolled", "name", "state", "targets"]);
        expect(row.targets).toEqual([{kind: "tcp", host: "10.0.0.5", port: 25, class: "smtp", label: "Prod SMTP"}]);
        expect(row.adminTargetCount).toBe(1);
        expect(row.designated).toBe(true);
        expect(row.designatedAt).toBe(T0.toISOString());
    });
    it("an agent without a designation is not_runner with no targets; invalid stored targets show as none", () => {
        const a = toRunnerRow({...DB_ROW, designatedAt: null, probeTargets: [], eligibility: "not_a_runner", isolation: null});
        expect(a.state).toEqual({kind: "not_runner"});
        expect(a.designated).toBe(false);
        expect(toRunnerRow({...DB_ROW, probeTargets: "garbage"}).targets).toEqual([]);
    });
});

describe("refusal labels", () => {
    it("every code in the runner vocabulary has a plain sentence", () => {
        for (const c of REFUSAL_CODES) expect(RUNNER_ERRORS[c]?.length, c).toBeGreaterThan(8);
    });
    it("every code the services can return has a label (scraped from the service sources)", () => {
        const src = ["src/fork/runner/service.ts", "src/fork/agent-channel/admin.ts"].map((f) => readFileSync(path.join(ROOT, f), "utf8")).join("\n");
        const found = new Set<string>();
        for (const m of src.matchAll(/\brefuse\(\s*"([a-z_]+)"/g)) found.add(m[1]);
        for (const m of src.matchAll(/\breturn\s*\{ok:\s*false,\s*code:\s*"([a-z_]+)"/g)) found.add(m[1]);
        for (const m of src.matchAll(/\bdenied\([^)]*"([a-z_]+)"/g)) found.add(m[1]);
        const adminRefusal = /export type Refusal = \{ok: false; code: ([^;]+?); message/.exec(src)?.[1] ?? "";
        for (const m of adminRefusal.matchAll(/"([a-z_]+)"/g)) found.add(m[1]);
        expect(found.size).toBeGreaterThan(20);
        const missing = [...found].filter((c) => !RUNNER_ERRORS[c as keyof typeof RUNNER_ERRORS]);
        expect(missing).toEqual([]);
    });
    it("the transport refusals the probe can return are labelled", () => {
        for (const c of ["insecure_transport", "invalid_url", "signing_unavailable", "rate_limited", "step_up_failed"]) expect(RUNNER_ERRORS[c as keyof typeof RUNNER_ERRORS]).toBeTruthy();
    });
});

describe("honest copy", () => {
    const BANNED = /\b(safe|safely|safety|ready|secure|securely|security|protected|protect|guaranteed)\b/i;
    const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : typeof v === "function" ? [] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
    it("labels.ts never says safe, ready, secure or protected", () => {
        expect(strings(RUNNER).filter((s) => BANNED.test(s))).toEqual([]);
        expect(strings(RUNNER_ERRORS).filter((s) => BANNED.test(s))).toEqual([]);
        expect(readFileSync(path.join(ROOT, "src/fork/ui/runner/labels.ts"), "utf8").match(/"[^"\n]*"/g)?.filter((s) => BANNED.test(s)) ?? []).toEqual([]);
    });
    it("every state renders a sentence without those words; the 8 listed states keep their wording", () => {
        const states: RunnerUiState[] = [
            {kind: "not_runner"}, {kind: "awaiting_role"}, {kind: "unchecked"}, {kind: "checking"}, {kind: "isolated", probedAt: T0.toISOString(), unreachableCount: 3},
            {kind: "not_isolated", probedAt: T0.toISOString(), reachedClasses: ["smtp", "database"]}, {kind: "check_failed"}, {kind: "out_of_date", reason: "stale"}, {kind: "out_of_date", reason: "targets_changed"},
            ...(["not_enrolled", "agent_disabled", "agent_mapped_to_environment", "agent_has_databases"] as const).map((reason) => ({kind: "ineligible", reason}) as RunnerUiState),
        ];
        for (const s of states) expect(stateText(s).label + " " + stateText(s).detail, s.kind).not.toMatch(BANNED);
        expect(stateText({kind: "not_runner"}).label).toBe("Not a runner");
        expect(stateText({kind: "awaiting_role"}).label).toBe("Designated, waiting for the agent to report the role");
        expect(stateText({kind: "unchecked"}).label).toBe("Isolation not checked yet");
        expect(stateText({kind: "checking"}).label).toBe("Checking");
        expect(stateText({kind: "isolated", probedAt: T0.toISOString(), unreachableCount: 3}).label).toMatch(/^Isolated, could not reach 3 targets \(2026-12-05 10:00 UTC\)$/);
        expect(stateText({kind: "isolated", probedAt: T0.toISOString(), unreachableCount: 1}).label).toMatch(/could not reach 1 target \(/);
        expect(stateText({kind: "not_isolated", probedAt: T0.toISOString(), reachedClasses: ["smtp", "database"]}).label).toBe("Not isolated, reached: database, mail server");
        expect(stateText({kind: "check_failed"}).label).toBe("Check failed");
        expect(stateText({kind: "out_of_date", reason: "stale"}).label).toBe("Out of date");
    });
    it("every target class has a plain name", () => {
        for (const c of TARGET_CLASSES) expect(RUNNER.classes[c], c).toBeTruthy();
    });
});

describe("targets form validation (same limits as parseAdminTargets)", () => {
    const d = (o: Partial<TargetDraft> = {}): TargetDraft => ({...EMPTY_DRAFT, kind: "tcp", host: "10.20.30.40", port: "25", class: "smtp", label: "Prod SMTP", ...o});
    const asServerJson = (drafts: TargetDraft[]) => {
        const r = checkTargets(drafts);
        return r.ok ? r.targets : null;
    };
    it("a valid list becomes exactly the shape the action takes, and the server parser accepts it", () => {
        const t = asServerJson([d(), d({kind: "dns_name", host: "db.example.org", port: "", class: "database", label: "DB name"}), d({kind: "dns_tcp", host: "10.20.30.53", port: "53", class: "dns", label: "Resolver"}), d({host: " mail.example.org ", label: "Mail"})]);
        expect(t).toEqual([
            {kind: "tcp", host: "10.20.30.40", port: 25, class: "smtp", label: "Prod SMTP"}, {kind: "dns_name", host: "db.example.org", class: "database", label: "DB name"},
            {kind: "dns_tcp", host: "10.20.30.53", port: 53, class: "dns", label: "Resolver"}, {kind: "tcp", host: "mail.example.org", port: 25, class: "smtp", label: "Mail"},
        ]);
        expect(Array.isArray(parseAdminTargets(t))).toBe(true);
    });
    it.each([
        ["empty host", d({host: ""}), "host"], ["a URL", d({host: "http://10.0.0.1"}), "host"], ["userinfo", d({host: "user@10.0.0.1"}), "host"], ["a path", d({host: "10.0.0.1/x"}), "host"],
        ["uppercase hostname", d({host: "Mail.Example.org"}), "host"], ["numeric last label", d({host: "10.0.0.999"}), "host"], ["a single-label name", d({host: "localhost"}), "host"],
        ["no port", d({port: ""}), "port"], ["port 0", d({port: "0"}), "port"], ["port 65536", d({port: "65536"}), "port"], ["a fractional port", d({port: "25.5"}), "port"], ["a text port", d({port: "abc"}), "port"],
        ["bad label", d({label: "<script>"}), "label"], ["empty label", d({label: ""}), "label"], ["label over 64", d({label: "a".repeat(65)}), "label"],
        ["dns_tcp with a hostname", d({kind: "dns_tcp", host: "ns.example.org", port: "53", class: "dns"}), "host"], ["dns_name with an IP", d({kind: "dns_name", host: "10.0.0.1", port: ""}), "host"],
        ["a class that is derived", d({class: "dashboard" as never}), "class"],
    ])("refuses %s with a message on the %s field, and the server parser refuses it too", (_n, draft, field) => {
        const r = checkTargets([draft]);
        expect(r.ok).toBe(false);
        if (!r.ok) { expect(r.errors[0]?.field).toBe(field); expect(r.errors[0]?.message.length).toBeGreaterThan(5); }
        const raw = {kind: draft.kind, host: draft.host.trim(), ...(draft.port.trim() ? {port: Number(draft.port)} : {}), class: draft.class, label: draft.label};
        expect(parseAdminTargets([raw])).toBe("target_invalid");
    });
    it("dns_name ignores a typed port instead of sending it", () => {
        expect(asServerJson([d({kind: "dns_name", host: "db.example.org", port: "5432", class: "database"})])).toEqual([{kind: "dns_name", host: "db.example.org", class: "database", label: "Prod SMTP"}]);
    });
    it("refuses more than 24 entries, and 24 is fine", () => {
        expect(checkTargets(Array.from({length: 25}, () => d())).ok).toBe(false);
        expect(checkTargets(Array.from({length: 24}, () => d())).ok).toBe(true);
    });
    it("never rejects what the server accepts (client ⊇ server) on a corpus", () => {
        const corpus: TargetDraft[] = [d(), d({host: "2001:db8::1", port: "443", class: "webhook", label: "v6"}), d({host: "a-b.example.org"}), d({host: "1.2.3.4"}), d({kind: "dns_name", host: "x.y.example.org", port: ""})];
        for (const draft of corpus) {
            const r = checkTargets([draft]);
            if (r.ok) continue;
            expect(Array.isArray(parseAdminTargets([{kind: draft.kind, host: draft.host, ...(draft.port ? {port: Number(draft.port)} : {}), class: draft.class, label: draft.label}])), JSON.stringify(draft)).toBe(false);
        }
    });
});
