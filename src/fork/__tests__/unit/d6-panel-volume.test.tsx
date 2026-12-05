// @vitest-environment jsdom
import {cleanup, render, screen} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import {axeViolations} from "@/fork/__tests__/axe";
import type {IntegrityView} from "@/fork/restore-run/derive";
import type {RestoreRunView} from "@/fork/restore-run/view";
import type {TestRestoreView} from "@/fork/test-restore/view";
import {DEFAULT_TR_SCHEDULE} from "@/fork/test-restore/vocab";

vi.mock("next/navigation", () => ({useRouter: () => ({refresh: vi.fn(), push: vi.fn()})}));
vi.mock("@/fork/actions/test-restore.action", () => ({setTestRestoreScheduleAction: vi.fn(), runTestRestoreNowAction: vi.fn(), wipeTestRestoreNowAction: vi.fn()}));
vi.mock("@/fork/actions/restore-plan.action", () => ({setStackPrivacyAction: vi.fn()}));
vi.mock("@/fork/actions/restore-run.action", () => ({getRestoreRunViewAction: vi.fn(), approveRestorePolicyAction: vi.fn(), cancelRestoreRunAction: vi.fn(), cleanupRestoreRunAction: vi.fn()}));

import {RunView} from "@/fork/ui/recovery/run-view.client";
import {TR, integrityLines} from "@/fork/ui/stacks/test-restore/labels";
import {TestRestorePanel, lastResultLines} from "@/fork/ui/stacks/test-restore/test-restore-panel";
import {StatusAnnouncer} from "@/fork/ui/status-announcer";

afterEach(cleanup);

const SID = "0b7e1c1e-7f3a-4b6e-9a40-111111111111";
const AGENT = "0b7e1c1e-7f3a-4b6e-9a40-222222222222";
const base: IntegrityView = {checked: 0, failed: 0, notSupported: 0};
const vols = (o: Partial<NonNullable<IntegrityView["volumes"]>> = {}): NonNullable<IntegrityView["volumes"]> => ({archives: 1, filesOk: 0, noSqlite: 0, skippedCount: 0, skipped: [], ...o});

type Last = NonNullable<TestRestoreView["last"]>;
const last = (o: Partial<Last> = {}): Last => ({runId: "0b7e1c1e-7f3a-4b6e-9a40-333333333333", state: "succeeded", reason: null, trigger: "manual", startedAt: "2031-01-02T03:00:00.000Z", finishedAt: "2031-01-02T03:02:05.000Z",
    durationSeconds: 125, integrity: base, wipe: {state: "verified", reason: null, finishedAt: "2031-01-02T03:03:00.000Z"}, ...o});
const view = (l: Last): TestRestoreView => ({
    schedule: {configured: true, enabled: true, preset: "weekly", timezone: "UTC", cron: "30 3 * * 0", nextRuns: [], targetAgentName: "lab-test", staleAfterDays: 14, paused: null, lastOutcome: null},
    privacy: {containsPersonalData: false, optIn: false}, facet: {daysAgo: 0, stale: false}, last: l,
    admin: {restoreRoot: "/srv/restore", candidates: [{id: AGENT, name: "lab-test"}], schedule: {...DEFAULT_TR_SCHEDULE}, targetAgentId: AGENT},
    can: {configure: true, runNow: true, wipeNow: true},
});
const panel = (l: Last) => render(<StatusAnnouncer><TestRestorePanel view={view(l)} stackId={SID} isAdmin configLocked={false}/></StatusAnnouncer>);
const lines = () => [...screen.getByTestId("tr-integrity").querySelectorAll("li")].map((x) => x.textContent);

describe("D6 volume scan lines (Schedule panel)", () => {
    it("1 files passed: 'N SQLite file(s) in volume archives passed the engine integrity check'", () => {
        panel(last({integrity: {...base, checked: 1, volumes: vols({filesOk: 3})}}));
        expect(lines()).toEqual([TR.integrity.checked(1), "3 SQLite files in volume archives passed the engine integrity check."]);
        expect(TR.integrity.volumeOk(1)).toBe("1 SQLite file in volume archives passed the engine integrity check.");
    });
    it("2 no SQLite file found: says it was verified by signed checksums only", () => {
        panel(last({integrity: {...base, volumes: vols({archives: 2, noSqlite: 2})}}));
        expect(lines()).toEqual(["No SQLite file found in 2 volume archives: verified by signed checksums only."]);
    });
    it("3 skipped: 'not engine-verified' with the reason per file and a remainder line", () => {
        panel(last({integrity: {...base, volumes: vols({filesOk: 1, skippedCount: 7, skipped: [{path: "data/big.db", reason: "file_too_large"}, {path: "data/b.db", reason: "archive_budget"}, {path: "data/c.db", reason: "too_many_files"}]})}}));
        const l = lines();
        expect(l).toContain("7 SQLite files in volume archives not engine-verified (over a size or file-count limit).");
        expect(l).toContain("Not engine-verified: data/big.db (file over the size limit of the check)");
        expect(l).toContain("Not engine-verified: data/b.db (archive over the total size limit of the check)");
        expect(l).toContain("Not engine-verified: data/c.db (more SQLite files than the check covers per archive)");
        expect(l).toContain("4 more not engine-verified, not listed.");
    });
    it("4 failure: the run did not finish, the failing file path is shown, nothing says it passed", () => {
        panel(last({state: "failed", reason: "integrity_failed", integrity: {...base, failed: 1, volumeFailure: {path: "data/kuma.db"}}}));
        const t = screen.getByTestId("tr-last").textContent!;
        expect(t).toContain("Did not finish: The restored data failed the database's own integrity check.");
        expect(lines()).toEqual(["A SQLite file in a volume archive failed the database's own integrity check: data/kuma.db"]);
        expect(t).not.toContain(TR.last.succeeded);
        expect(t).not.toMatch(/passed the engine integrity check/);
    });
    it("5 scan not available on an older agent", () => {
        panel(last({integrity: {...base, volumesUnavailable: 2}}));
        expect(lines()).toEqual(["Volume scan not available on this agent version: 2 volume archives verified by signed checksums only."]);
    });
    it("6 nothing volume-related for an old row (shape unchanged): same lines as before", () => {
        expect(lastResultLines(view(last({integrity: {checked: 2, failed: 0, notSupported: 1}})), "m").integrity).toEqual([TR.integrity.checked(2), TR.integrity.notSupported(1)]);
        expect(integrityLines(null, true)).toEqual([TR.integrity.none]);
        expect(integrityLines(null, false)).toEqual([]);
    });
    it("7 the path is untrusted: markup stays text, control and bidi characters are replaced, length is bounded, no element is created", () => {
        const evil = `<img src=x onerror=alert(1)>‮${"A".repeat(10_000)}`;
        const {container} = panel(last({state: "failed", reason: "integrity_failed", integrity: {...base, failed: 1, volumeFailure: {path: evil}}}));
        expect(container.querySelector("img")).toBeNull();
        expect(container.querySelector("[onerror]")).toBeNull();
        const t = lines()[0]!;
        expect(t.startsWith("A SQLite file in a volume archive failed the database's own integrity check: <img src=x onerror=alert(1)>?")).toBe(true);
        expect(t.length).toBeLessThan(TR.integrity.volumeFailed("").length + 101);
        expect(t).not.toContain("‮");
    });
    it("8 axe clean with every volume line present", async () => {
        const {container} = panel(last({integrity: {...base, checked: 1, notSupported: 1, volumeFailure: undefined, volumesUnavailable: 1, volumes: vols({filesOk: 1, noSqlite: 1, skippedCount: 1, skipped: [{path: "p.db", reason: "file_too_large"}]})}}));
        expect(await axeViolations(container)).toEqual([]);
    });
});

describe("D6 volume scan lines (restore run page)", () => {
    const now = new Date();
    const run = (o: Partial<RestoreRunView>): RestoreRunView => ({
        id: "0b7e1c1e-7f3a-4b6e-9a40-bbbbbbbbbbbb", planId: "0b7e1c1e-7f3a-4b6e-9a40-aaaaaaaaaaaa", planHash: "h".repeat(64), stackId: SID, rpSequence: 8, targetAgentName: "lab-test", targetProject: "notes", purpose: "test_restore", mode: "new_stack",
        state: "succeeded", reason: null, failedStep: null, verification: "data_verified", createdAt: new Date(now.getTime() - 3600_000).toISOString(), deadlineAt: new Date(now.getTime() + 86_400_000).toISOString(), finishedAt: now.toISOString(), cancelRequested: false,
        steps: [], awaiting: null, services: [], overrides: {applicable: true, missingRequired: 0, frozen: false}, cleanup: null, nextSteps: [], trigger: "manual", integrity: null, wipe: null, ...o,
    } as RestoreRunView);
    const page = (v: RestoreRunView) => render(<StatusAnnouncer><RunView initial={v} appName="notes" canExecute canApproveProduction locked={false} serverNowIso={now.toISOString()}/></StatusAnnouncer>);
    it("9 a test restore shows the data-check section with the volume lines, as a labelled list", async () => {
        const {container} = page(run({integrity: {...base, volumes: vols({filesOk: 2})}}));
        const sec = screen.getByTestId("run-integrity");
        expect(sec.getAttribute("aria-labelledby")).toBe("int-h");
        expect(sec.querySelector("h2")?.textContent).toBe("Data check");
        expect([...sec.querySelectorAll("li")].map((x) => x.textContent)).toEqual(["2 SQLite files in volume archives passed the engine integrity check."]);
        expect(await axeViolations(container)).toEqual([]);
    });
    it("10 failed run: the failing path is shown as text; a plain restore (not a test restore) shows no such section", () => {
        page(run({state: "failed", reason: "integrity_failed", integrity: {...base, failed: 1, volumeFailure: {path: "<b>x</b>.db"}}}));
        const sec = screen.getByTestId("run-integrity");
        expect(sec.querySelector("b")).toBeNull();
        expect(sec.textContent).toContain("<b>x</b>.db");
        cleanup();
        page(run({purpose: "restore", integrity: null}));
        expect(screen.queryByTestId("run-integrity")).toBeNull();
    });
});
