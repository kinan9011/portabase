// @vitest-environment jsdom
import {cleanup, render, screen, within} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {axeViolations} from "@/fork/__tests__/axe";
import type {RestorePlanView} from "@/fork/restore/service";

const h = vi.hoisted(() => ({check: vi.fn()}));
// the plan screen's client islands import server actions: stub them (only the host-facts check is exercised here)
vi.mock("next/navigation", () => ({useRouter: () => ({refresh: vi.fn(), push: vi.fn()})}));
vi.mock("@/fork/actions/restore-plan.action", () => ({approveRestorePlanAction: vi.fn(), createRestorePlanAction: vi.fn()}));
vi.mock("@/fork/actions/restore-run.action", () => ({startRestoreRunAction: vi.fn(), listRestoreRunsAction: vi.fn(), checkHostFactsAction: (...a: unknown[]) => h.check(...a)}));
vi.mock("@/fork/actions/stack-config.action", () => ({setRestoreOverridesAction: vi.fn(), clearRestoreOverridesAction: vi.fn()}));
vi.mock("@tanstack/react-query", () => ({useMutation: () => ({mutateAsync: vi.fn(), isPending: false, mutate: vi.fn()})}));

import {PlanScreen} from "@/fork/ui/recovery/plan-view";
import {toPlanUi} from "@/fork/ui/recovery/model";
import {RECOVERY} from "@/fork/ui/recovery/labels";
import {HOST_FACTS_POLL_MS, HOST_FACTS_WAIT_MS, checkMachine} from "@/fork/ui/recovery/wizard-steps.client";

const now = new Date("2026-11-07T12:00:00Z");
const view = (hostFacts: RestorePlanView["hostFacts"]): RestorePlanView => ({
    id: "0b7e1c1e-7f3a-4b6e-9a40-aaaaaaaaaaaa", planHash: "h".repeat(64), createdAt: now.toISOString(), expiresAt: "2026-11-08T12:00:00.000Z", freshness: "fresh", outcome: "ready", purpose: "restore", mode: "new_stack",
    stackId: "0b7e1c1e-7f3a-4b6e-9a40-111111111111", targetAgentId: "0b7e1c1e-7f3a-4b6e-9a40-444444444444", totals: {artifacts: 1, actions: 1, plaintextBytes: 1024},
    rp: {id: "0b7e1c1e-7f3a-4b6e-9a40-333333333333", sequence: 8, verifiedAt: now.toISOString()},
    target: {agentName: "new-box", hostRole: "test", hostRoleSource: "environment", project: "notes", restoreRoot: "/srv/restore"},
    actions: [{id: "a0123456789ac", order: 1, phase: "start", kind: "compose_up", op: "create", risk: "safe", destructive: false, resource_key: null, artifact_ids: [], expect: {plaintext_sha256: null, plaintext_size: null},
        source: {role: null, dbms: null, member: null, original_path: null, service: null}, destination: {kind: "project", name: "notes", path: null, relative_path: null}, reasons: []}],
    preconditions: [{code: "arch_compat", state: "deferred", checked_by: "agent", reason: null}], approvalsRequired: [], approvalsGiven: [],
    secrets: [], decisions: [], composeFindings: [], composeFindingsBasis: "inventory", blockers: [], hostFacts,
} as RestorePlanView);
const screenOf = (hf: RestorePlanView["hostFacts"]) => render(<PlanScreen plan={toPlanUi(view(hf))} appName="Notes" backupLabel="7 Nov" validUntil="tomorrow" overrides={null} overridesRateLimited={false} locked={false}
    canExecute canApproveProduction canEditOverrides={false} usedRunId={null}/>);
const FORBIDDEN = /restore[- ]?tested|data verified|healthy|verified/i;
afterEach(cleanup);

describe("#141 plan view: 'What Portabase checked' (honest, text only)", () => {
    it("all facts: machine type with when, free space for downloaded files WITHOUT volumes, images already there; axe clean", async () => {
        const {container} = screenOf({checkedSecondsBefore: 12, arch: "amd64", freeDiskBytes: 50 * 1024 ** 3, imagesPresent: [{ref: "postgres:16", platforms: ["amd64"]}]});
        const sec = screen.getByTestId("plan-checked");
        expect(within(sec).getByRole("heading", {level: 2, name: "What Portabase checked on new-box"})).toBeTruthy();
        expect(screen.getByTestId("checked-arch").textContent).toBe("Machine type: amd64 (checked just before this plan was made)");
        expect(screen.getByTestId("checked-disk").textContent).toMatch(/^Free space for downloaded files: 50 GiB \(volumes not included\) Space for Docker volumes was not checked\. The machine checks free space again when the restore runs\.$/);
        expect(screen.getByTestId("checked-images").textContent).toBe("App images already on this machine:postgres:16 (amd64)");
        expect(sec.textContent).toContain("This can change before the restore runs.");
        expect(sec.textContent).not.toMatch(FORBIDDEN);
        expect(await axeViolations(container)).toEqual([]);
    });
    it("older answer says how much older; unknown values are left out (the deferred wording stays)", () => {
        screenOf({checkedSecondsBefore: 300, arch: "arm64", freeDiskBytes: null, imagesPresent: []});
        expect(screen.getByTestId("checked-arch").textContent).toBe("Machine type: arm64 (checked 5 min before this plan was made)");
        expect(screen.queryByTestId("checked-disk")).toBeNull();
        expect(screen.queryByTestId("checked-images")).toBeNull();
        expect(screen.getByTestId("plan-deferred")).toBeTruthy();
    });
    it("nothing checked: no section at all (exactly today's screen)", () => {
        screenOf(null);
        expect(screen.queryByTestId("plan-checked")).toBeNull();
        cleanup();
        screenOf(undefined);
        expect(screen.queryByTestId("plan-checked")).toBeNull();
    });
    it("untrusted image references are rendered as text, never markup", () => {
        const evil = "<img src=x onerror=alert(1)>";
        const {container} = screenOf({checkedSecondsBefore: 0, arch: null, freeDiskBytes: null, imagesPresent: [{ref: evil, platforms: ["amd64"]}]});
        expect(container.querySelector("img")).toBeNull();
        expect(screen.getByTestId("checked-images").textContent).toContain(evil);
        expect(screen.queryByTestId("checked-arch")).toBeNull(); // unknown machine type: no line, never "null"
        expect(screen.getByTestId("plan-checked").textContent).not.toMatch(/null|undefined/);
    });
    it("every new string is honest (no tested / verified / healthy claim) and says 'volumes not included'", () => {
        const c = RECOVERY.plan.checked;
        const all = [c.title("m"), c.when(0), c.when(600), c.arch("amd64", "w"), c.disk("1 GB"), c.diskNote, c.images, c.image("r", "amd64"), c.snapshot("w"), RECOVERY.machine.checking].join(" ");
        expect(all).not.toMatch(FORBIDDEN);
        expect(c.disk("1 GB")).toContain("(volumes not included)");
        expect(c.when(59)).toBe("checked just before this plan was made");
        expect(c.when(60)).toBe("checked 1 min before this plan was made");
    });
});

describe("#141 wizard: check the machine, wait at most 40 s, never block planning", () => {
    const A = {rpId: "r", agentId: "a"};
    let t = 0;
    const clock = {now: () => t, sleep: async (ms: number) => { t += ms; }};
    beforeEach(() => { t = 0; h.check.mockReset(); });
    it("an agent without the capability (taskId null): one call, no wait", async () => {
        h.check.mockResolvedValueOnce({data: {ok: true, taskId: null, done: true}});
        await checkMachine(A, clock);
        expect(h.check).toHaveBeenCalledTimes(1);
        expect(h.check).toHaveBeenCalledWith(A);
        expect(t).toBe(0);
    });
    it("polls with the task id until done", async () => {
        h.check.mockResolvedValueOnce({data: {ok: true, taskId: "t1", done: false}}).mockResolvedValueOnce({data: {ok: true, taskId: "t1", done: false}}).mockResolvedValueOnce({data: {ok: true, taskId: "t1", done: true}});
        await checkMachine(A, clock);
        expect(h.check).toHaveBeenCalledTimes(3);
        expect(h.check).toHaveBeenLastCalledWith({...A, taskId: "t1"});
        expect(t).toBe(2 * HOST_FACTS_POLL_MS);
    });
    it("gives up after the cap", async () => {
        h.check.mockResolvedValue({data: {ok: true, taskId: "t1", done: false}});
        await checkMachine(A, clock);
        expect(HOST_FACTS_WAIT_MS).toBe(40_000);
        expect(t).toBe(HOST_FACTS_WAIT_MS);
        expect(h.check).toHaveBeenCalledTimes(1 + HOST_FACTS_WAIT_MS / HOST_FACTS_POLL_MS);
    });
    it.each([
        ["a refusal", {data: {ok: false, code: "capability_missing"}}], ["a server error", {serverError: "x"}], ["no data", undefined],
    ])("%s at the start ends the wait at once", async (_n, r) => {
        h.check.mockResolvedValueOnce(r);
        await checkMachine(A, clock);
        expect(h.check).toHaveBeenCalledTimes(1);
    });
    it("a refusal or a throw while polling ends the wait (never throws)", async () => {
        h.check.mockResolvedValueOnce({data: {ok: true, taskId: "t1", done: false}}).mockResolvedValueOnce({data: {ok: false, code: "locked"}});
        await checkMachine(A, clock);
        expect(h.check).toHaveBeenCalledTimes(2);
        h.check.mockReset();
        h.check.mockRejectedValueOnce(new Error("network"));
        await expect(checkMachine(A, clock)).resolves.toBeUndefined();
    });
});
