// @vitest-environment jsdom
import {cleanup, render, screen, within} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import {axeViolations} from "@/fork/__tests__/axe";
import type {RestoreRunView} from "@/fork/restore-run/view";

// the run page imports server actions: stub them like the other run-view tests (nothing here calls them)
vi.mock("@/fork/actions/restore-run.action", () => ({getRestoreRunViewAction: vi.fn(), approveRestorePolicyAction: vi.fn(), cancelRestoreRunAction: vi.fn(), cleanupRestoreRunAction: vi.fn()}));
vi.mock("next/navigation", () => ({useRouter: () => ({refresh: vi.fn(), push: vi.fn()})}));

import {SettleBlock} from "@/fork/ui/recovery/settle-block";
import {RunView} from "@/fork/ui/recovery/run-view.client";
import {StatusAnnouncer} from "@/fork/ui/status-announcer";
import {runHeadline} from "@/fork/ui/recovery/model";
import {SETTLE} from "@/fork/ui/recovery/labels";
import {TONE_MAP} from "@/fork/ui/tone";

type Probe = NonNullable<RestoreRunView["settleProbe"]>;
const probe = (o: Partial<Probe> = {}): Probe => ({status: "confirmed", settleSeconds: 30, hasResult: true, reason: null, missing: [], ignored: 0, truncated: false,
    services: [{service: "web", replica: 1, state: "running", health: "healthy", restartCount: 0, exitCode: null}, {service: "db", replica: 1, state: "running", health: "none", restartCount: 0, exitCode: null}], ...o});
afterEach(cleanup);

describe("#149 'Containers after start'", () => {
    it("confirmed: the honest sentence, a heading, one row per container with state and health in plain words", async () => {
        const {container} = render(<SettleBlock probe={probe()}/>);
        const sec = screen.getByTestId("run-settle");
        expect(within(sec).getByRole("heading", {name: "Containers after start"})).toBeTruthy();
        expect(screen.getByTestId("run-settle-lead").textContent).toBe("Containers were up and healthy 30 seconds after start. This does not check the restored data.");
        expect(sec.textContent).toMatch(/web.*Running.*health check passing/);
        expect(sec.textContent).toMatch(/db.*Running.*no health check/);
        expect(container.querySelector("span.inline-flex")!.className.includes(TONE_MAP.success.badge)).toBe(true);
        expect(sec.textContent).not.toMatch(/tested|verified/i);
        expect(await axeViolations(container)).toEqual([]);
    });
    it("not confirmed with findings: unhealthy, stopped with exit code, restarts, missing, ignored, truncated are all said in words", async () => {
        const p = probe({status: "not_confirmed", services: [
            {service: "web", replica: 1, state: "running", health: "unhealthy", restartCount: 0, exitCode: null},
            {service: "job", replica: 2, state: "exited", health: "none", restartCount: 3, exitCode: 137}], missing: ["worker", "cron"], ignored: 2, truncated: true});
        const {container} = render(<SettleBlock probe={p}/>);
        const sec = screen.getByTestId("run-settle");
        expect(screen.getByTestId("run-settle-lead").textContent).toBe(SETTLE.notConfirmed(30));
        expect(sec.textContent).toMatch(/web.*Running.*health check failing/);
        expect(sec.textContent).toMatch(/job.*copy 2.*Stopped.*restarted 3 times, stopped with exit code 137/);
        const notes = screen.getByTestId("run-settle-notes").textContent ?? "";
        expect(notes).toContain("No container was found for: worker, cron");
        expect(notes).toContain("2 containers could not be read.");
        expect(notes).toContain("Only the first 64 containers were checked.");
        expect(await axeViolations(container)).toEqual([]);
    });
    it("no result at all (the probe could not run): says so, shows no container list, keeps the restore finished", async () => {
        const {container} = render(<SettleBlock probe={probe({status: "not_confirmed", hasResult: false, services: [], reason: "restore_failed"})}/>);
        expect(screen.getByTestId("run-settle-lead").textContent).toBe(SETTLE.noResult);
        expect(screen.getByTestId("run-settle").querySelector("ul")).toBeNull();
        expect(await axeViolations(container)).toEqual([]);
    });
    it("pending: a waiting sentence only", async () => {
        const {container} = render(<SettleBlock probe={probe({status: "pending", hasResult: false, services: []})}/>);
        expect(screen.getByTestId("run-settle-lead").textContent).toBe(SETTLE.pending);
        expect(await axeViolations(container)).toEqual([]);
    });
    it("a result with an empty container list says so", () => {
        render(<SettleBlock probe={probe({status: "not_confirmed", services: []})}/>);
        expect(screen.getByTestId("run-settle").textContent).toContain(SETTLE.emptyList);
    });
    it("untrusted names render as TEXT: markup in a name creates no element, and a very long name is wrapped, not truncated away", () => {
        const evil = "<img src=x onerror=alert(1)>";
        const long = "a".repeat(128);
        const {container} = render(<SettleBlock probe={probe({status: "not_confirmed", missing: [evil], services: [{service: long, replica: 1, state: "running", health: "healthy", restartCount: 0, exitCode: null}]})}/>);
        expect(container.querySelector("img")).toBeNull();
        expect(screen.getByTestId("run-settle-notes").textContent).toContain(evil);
        expect(container.textContent).toContain(long);
        expect(container.querySelector("span.break-all")?.textContent).toBe(long);
    });
    it("an unknown state or health (never expected) reads as a neutral word, never as the raw agent string", () => {
        render(<SettleBlock probe={probe({services: [{service: "web", replica: 1, state: "WEIRD_STATE", health: "WEIRD_HEALTH", restartCount: 0, exitCode: null}]})}/>);
        const t = screen.getByTestId("run-settle").textContent ?? "";
        expect(t).toContain("Unknown");
        expect(t).not.toContain("WEIRD");
    });
    it("a running container that is unhealthy does not get the success tone", () => {
        const {container} = render(<SettleBlock probe={probe({services: [{service: "web", replica: 1, state: "running", health: "unhealthy", restartCount: 0, exitCode: null}]})}/>);
        const badge = container.querySelector("span.inline-flex")!;
        expect(badge.textContent).toBe("Running");
        expect(badge.className.includes(TONE_MAP.success.badge)).toBe(false);
        expect(badge.className.includes(TONE_MAP.danger.badge)).toBe(true);
    });
});

describe("#149 run page", () => {
    const now = new Date().toISOString();
    const view = (o: Partial<RestoreRunView>): RestoreRunView => ({
        id: "0b7e1c1e-7f3a-4b6e-9a40-bbbbbbbbbbbb", planId: "0b7e1c1e-7f3a-4b6e-9a40-aaaaaaaaaaaa", planHash: "h".repeat(64), stackId: "0b7e1c1e-7f3a-4b6e-9a40-111111111111", rpSequence: 8, targetAgentName: "clean-host", targetProject: "notes",
        purpose: "restore", mode: "new_stack", state: "succeeded", reason: null, failedStep: null, verification: "verified_by_probe", createdAt: now, deadlineAt: now, finishedAt: now, cancelRequested: false,
        steps: [{name: "check_services", status: "done", startedAt: null, finishedAt: null, code: null, attempts: 1, task: null}, {name: "settle_probe", status: "done", startedAt: null, finishedAt: null, code: null, attempts: 1, task: {status: "succeeded", reason: null}}],
        awaiting: null, services: [{service: "web", state: "running"}], overrides: {applicable: false, missingRequired: 0, frozen: false}, cleanup: null, nextSteps: [], trigger: "manual", integrity: null, wipe: null, settleProbe: probe(), ...o,
    } as RestoreRunView);
    const ui = (v: RestoreRunView) => render(<StatusAnnouncer><RunView initial={v} appName="notes" canExecute canApproveProduction locked={false} serverNowIso={now}/></StatusAnnouncer>);

    it("verified_by_probe: the headline names the seconds and says the data is not checked; the block and the step label are present", async () => {
        const {container} = ui(view({}));
        expect(screen.getByTestId("run-headline").textContent).toBe("Restore finished — the app was started. Containers were up and healthy 30 seconds after start. This does not check the restored data.");
        expect(screen.getByTestId("run-settle")).toBeTruthy();
        expect(container.textContent).toContain("Look at the containers again after a short wait");
        expect(await axeViolations(container)).toEqual([]);
    });
    it("started with a probe that could not confirm: the old 'started' headline stays and the block explains why; no success claim beyond that", async () => {
        const {container} = ui(view({verification: "started", settleProbe: probe({status: "not_confirmed", services: [{service: "web", replica: 1, state: "exited", health: "none", restartCount: 0, exitCode: 1}]})}));
        expect(screen.getByTestId("run-headline").textContent).toMatch(/the app was started\. All its services were running right after start/);
        expect(screen.getByTestId("run-headline").textContent).not.toMatch(/up and healthy/);
        expect(screen.getByTestId("run-settle-lead").textContent).toMatch(/could not confirm/);
        expect(await axeViolations(container)).toEqual([]);
    });
    it("a run without a probe (older agent) renders exactly as before: no block", () => {
        ui(view({verification: "started", settleProbe: null, steps: [{name: "check_services", status: "done", startedAt: null, finishedAt: null, code: null, attempts: 1, task: null}]}));
        expect(screen.queryByTestId("run-settle")).toBeNull();
    });
    it("runHeadline: verified_by_probe takes the seconds from the view, defaulting to 30; every other value is unchanged", () => {
        const base = {id: "x", state: "succeeded", reason: null, failedStep: null, steps: [], services: [], cleanup: null, cancelRequested: false, createdAt: now, finishedAt: now, deadlineAt: now, targetAgentName: "m"};
        expect(runHeadline({...base, verification: "verified_by_probe", settleProbe: probe({settleSeconds: 45})}).text).toContain("45 seconds after start");
        expect(runHeadline({...base, verification: "verified_by_probe"}).text).toContain("30 seconds after start");
        expect(runHeadline({...base, verification: "started"}).text).toMatch(/All its services were running right after start/);
    });
});
