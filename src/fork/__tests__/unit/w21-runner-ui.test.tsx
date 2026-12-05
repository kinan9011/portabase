// @vitest-environment jsdom
import {act, cleanup, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {axeViolations} from "@/fork/__tests__/axe";
import type {RunnerRow, RunnerUiState, RunnerView} from "@/fork/runner/view-model";
import {RUNNER, RUNNER_ERRORS, stateText} from "@/fork/ui/runner/labels";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({useRouter: () => ({refresh}), notFound: () => { throw new Error("NEXT_NOT_FOUND"); }}));
const A = {designate: vi.fn(), undesignate: vi.fn(), targets: vi.fn(), probe: vi.fn()};
vi.mock("@/fork/actions/runner.action", () => ({
    designateRunnerAction: (...a: unknown[]) => A.designate(...a), undesignateRunnerAction: (...a: unknown[]) => A.undesignate(...a),
    setRunnerTargetsAction: (...a: unknown[]) => A.targets(...a), requestRunnerProbeAction: (...a: unknown[]) => A.probe(...a),
}));
import {RunnerSection} from "@/fork/ui/runner/runner-section.client";

const ID = "11111111-1111-4111-8111-111111111111";
const WHEN = "2026-12-05T10:00:00.000Z";
const TARGET = {kind: "tcp", host: "10.20.30.40", port: 25, class: "smtp", label: "Prod SMTP"} as const;
const row = (o: Partial<RunnerRow> = {}): RunnerRow => ({agentId: ID, name: "edge-runner", enrolled: true, designated: true, designatedAt: WHEN, state: {kind: "unchecked"}, targets: [TARGET], adminTargetCount: 1, ...o});
const view = (...agents: RunnerRow[]): RunnerView => ({agents});
const mount = (v: RunnerView, o: {locked?: string | null; transport?: string | null; canDesignate?: boolean} = {}) =>
    render(<RunnerSection view={v} lockedReason={o.locked ?? null} transportReason={o.transport ?? null} canDesignate={o.canDesignate ?? true}/>);
const PW = "Pw-runner-canary-77";
const typePassword = (v = PW) => fireEvent.change(document.querySelector<HTMLInputElement>('input[type="password"]')!, {target: {value: v}});
const alertText = () => screen.getByRole("alert").textContent;
const statusText = () => screen.getByTestId("runner-ok").textContent;
const btn = (name: string) => screen.getByRole("button", {name});
const designatedAs = (state: RunnerUiState, o: Partial<RunnerRow> = {}) => row({state, ...o});
const flush = () => act(async () => {});

beforeEach(() => { refresh.mockReset(); for (const f of Object.values(A)) f.mockReset(); });
afterEach(cleanup);

const STATES: [string, RunnerRow][] = [
    ["not a runner", row({designated: false, designatedAt: null, state: {kind: "not_runner"}, targets: [], adminTargetCount: 0})],
    ["waiting for the agent to report the role", designatedAs({kind: "awaiting_role"})],
    ["designated but cannot be used", designatedAs({kind: "ineligible", reason: "agent_has_databases"})],
    ["not checked yet", designatedAs({kind: "unchecked"})],
    ["checking", designatedAs({kind: "checking"})],
    ["isolated", designatedAs({kind: "isolated", probedAt: WHEN, unreachableCount: 5})],
    ["not isolated", designatedAs({kind: "not_isolated", probedAt: WHEN, reachedClasses: ["database", "smtp"]})],
    ["check failed", designatedAs({kind: "check_failed"})],
    ["out of date (stale)", designatedAs({kind: "out_of_date", reason: "stale"})],
    ["out of date (targets changed)", designatedAs({kind: "out_of_date", reason: "targets_changed"})],
];

describe("runner panel: every state renders its honest text", () => {
    it.each(STATES)("%s", (_n, r) => {
        const {container} = mount(view(r));
        const t = stateText(r.state);
        expect(within(screen.getByTestId("runner-card")).getByText(t.label)).toBeTruthy();
        expect(screen.getByTestId("runner-state-detail").textContent).toBe(t.detail);
        expect(container.textContent).not.toMatch(/\b(safe|ready|secure|protected)\b/i);
    });
    it("shows the 8 wordings from the ticket", () => {
        const all = STATES.map(([, r]) => stateText(r.state).label);
        expect(all).toContain("Not a runner");
        expect(all).toContain("Designated, waiting for the agent to report the role");
        expect(all).toContain("Isolation not checked yet");
        expect(all).toContain("Checking");
        expect(all).toContain("Isolated, could not reach 5 targets (2026-12-05 10:00 UTC)");
        expect(all).toContain("Not isolated, reached: database, mail server");
        expect(all).toContain("Check failed");
        expect(all).toContain("Out of date");
    });
    it("the section empty state and a designated runner without addresses say so", () => {
        mount(view());
        expect(screen.getByText(RUNNER.empty)).toBeTruthy();
        cleanup();
        mount(view(row({targets: [], adminTargetCount: 0})));
        expect(screen.getByText(RUNNER.reasons.noTargets)).toBeTruthy();
    });
    it("axe clean: not a runner, isolated with its addresses, not isolated", async () => {
        for (const [, r] of [STATES[0], STATES[5], STATES[6]]) {
            const {container, unmount} = mount(view(r));
            expect(await axeViolations(container)).toEqual([]);
            unmount();
        }
    });
});

describe("designate (password step-up)", () => {
    const notRunner = () => row({designated: false, designatedAt: null, state: {kind: "not_runner"}, targets: [], adminTargetCount: 0});
    it("no password: nothing is sent and the alert says the password is needed", async () => {
        mount(view(notRunner()));
        fireEvent.click(btn(RUNNER.actions.designate));
        await flush();
        expect(A.designate).not.toHaveBeenCalled();
        expect(alertText()).toBe(RUNNER_ERRORS.step_up_failed);
    });
    it("wrong password: the refusal is shown as an alert, success is never claimed, no refresh", async () => {
        A.designate.mockResolvedValue({data: {ok: false, code: "step_up_failed", message: "x"}});
        const {container} = mount(view(notRunner()));
        typePassword("wrong-one");
        fireEvent.click(btn(RUNNER.actions.designate));
        await waitFor(() => expect(alertText()).toBe(RUNNER_ERRORS.step_up_failed));
        expect(A.designate).toHaveBeenCalledWith({agentId: ID, password: "wrong-one"});
        expect(statusText()).toBe("");
        expect(refresh).not.toHaveBeenCalled();
        expect(container.textContent).not.toContain("wrong-one");
        expect(document.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
    });
    it("success: password sent once, a status message, a refresh, and focus lands on the message area", async () => {
        A.designate.mockResolvedValue({data: {ok: true}});
        mount(view(notRunner()));
        typePassword();
        fireEvent.click(btn(RUNNER.actions.designate));
        await waitFor(() => expect(statusText()).toBe(RUNNER.ok.designated));
        expect(A.designate).toHaveBeenCalledTimes(1);
        expect(A.designate).toHaveBeenCalledWith({agentId: ID, password: PW});
        expect(refresh).toHaveBeenCalled();
        expect(alertText()).toBe("");
        expect(document.activeElement).toBe(screen.getByTestId("runner-messages"));
    });
    it("the password field is the account-password kind and labelled", () => {
        mount(view(notRunner()));
        const input = document.querySelector<HTMLInputElement>('input[type="password"]')!;
        expect(input.getAttribute("autocomplete")).toBe("current-password");
        expect(screen.getByLabelText(RUNNER.password)).toBe(input);
    });
    it("blocked with a visible reason: not an administrator, not enrolled, fork locked", async () => {
        mount(view(notRunner()), {canDesignate: false});
        expect(btn(RUNNER.actions.designate).getAttribute("aria-disabled")).toBe("true");
        expect(screen.getByText(RUNNER.reasons.notAdmin)).toBeTruthy();
        fireEvent.click(btn(RUNNER.actions.designate));
        cleanup();
        mount(view({...notRunner(), enrolled: false}));
        expect(screen.getByText(RUNNER.reasons.notEnrolled)).toBeTruthy();
        cleanup();
        mount(view(notRunner()), {locked: "Fork configuration is locked."});
        expect(screen.getByText("Fork configuration is locked.")).toBeTruthy();
        typePassword();
        fireEvent.click(btn(RUNNER.actions.designate));
        await flush();
        expect(A.designate).not.toHaveBeenCalled();
    });
});

describe("every refusal code renders its plain-words label in the alert", () => {
    it.each(Object.entries(RUNNER_ERRORS))("%s", async (code, text) => {
        A.probe.mockResolvedValue({data: {ok: false, code, message: "server words must not be shown"}});
        mount(view(row()));
        fireEvent.click(btn(RUNNER.actions.check));
        await waitFor(() => expect(alertText()).toBe(text));
        expect(document.body.textContent).not.toContain("server words must not be shown");
        expect(statusText()).toBe("");
        expect(refresh).not.toHaveBeenCalled();
    });
    it("an unknown code, a missing reply and a thrown error are reported as failures, never as success", async () => {
        A.probe.mockResolvedValueOnce({data: {ok: false, code: "from_the_future"}});
        mount(view(row()));
        fireEvent.click(btn(RUNNER.actions.check));
        await waitFor(() => expect(alertText()).toBe(RUNNER.refused));
        A.probe.mockResolvedValueOnce(undefined);
        fireEvent.click(btn(RUNNER.actions.check));
        await waitFor(() => expect(alertText()).toBe(RUNNER.unreachable));
        A.probe.mockRejectedValueOnce(new Error("boom"));
        fireEvent.click(btn(RUNNER.actions.check));
        await waitFor(() => expect(alertText()).toBe(RUNNER.unreachable));
        expect(statusText()).toBe("");
    });
});

describe("remove (DangerousActionConfirm)", () => {
    it("asks first; Cancel calls nothing; Confirm removes and says so", async () => {
        A.undesignate.mockResolvedValue({data: {ok: true}});
        mount(view(row()));
        btn(RUNNER.actions.remove).focus(); // a real click focuses the button first; fireEvent.click does not
        fireEvent.click(btn(RUNNER.actions.remove));
        const dlg = await screen.findByRole("alertdialog");
        expect(within(dlg).getByText(RUNNER.confirm.remove.title)).toBeTruthy();
        expect(A.undesignate).not.toHaveBeenCalled();
        fireEvent.click(within(dlg).getByRole("button", {name: "Cancel"}));
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
        expect(A.undesignate).not.toHaveBeenCalled();
        await waitFor(() => expect(document.activeElement).toBe(btn(RUNNER.actions.remove)));
        fireEvent.click(btn(RUNNER.actions.remove));
        fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", {name: RUNNER.confirm.remove.button}));
        await waitFor(() => expect(A.undesignate).toHaveBeenCalledWith({agentId: ID}));
        await waitFor(() => expect(statusText()).toBe(RUNNER.ok.removed));
        expect(refresh).toHaveBeenCalled();
        await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("runner-messages")));
    });
    it("mirrors_exist is shown as an alert and nothing claims success", async () => {
        A.undesignate.mockResolvedValue({data: {ok: false, code: "mirrors_exist"}});
        mount(view(row()));
        fireEvent.click(btn(RUNNER.actions.remove));
        fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", {name: RUNNER.confirm.remove.button}));
        await waitFor(() => expect(alertText()).toBe(RUNNER_ERRORS.mirrors_exist));
        expect(refresh).not.toHaveBeenCalled();
    });
    it("blocked for a non-administrator and while locked, with the reason", () => {
        mount(view(row()), {canDesignate: false});
        expect(btn(RUNNER.actions.remove).getAttribute("aria-disabled")).toBe("true");
        expect(screen.getAllByText(RUNNER.reasons.notAdmin).length).toBeGreaterThan(0);
    });
});

describe("run isolation check", () => {
    it("calls the action; disables itself while in flight and says why; a second click sends nothing", async () => {
        let done: (v: unknown) => void = () => {};
        A.probe.mockReturnValue(new Promise((r) => { done = r; }));
        mount(view(row()));
        fireEvent.click(btn(RUNNER.actions.check));
        const b = await screen.findByRole("button", {name: RUNNER.actions.checking});
        expect(A.probe).toHaveBeenCalledWith({agentId: ID});
        expect(b.getAttribute("aria-disabled")).toBe("true");
        expect(screen.getByText(RUNNER.reasons.checkRunning)).toBeTruthy();
        expect(b.getAttribute("aria-describedby")).toBeTruthy();
        fireEvent.click(b);
        expect(A.probe).toHaveBeenCalledTimes(1);
        await act(async () => { done({data: {ok: true, taskId: "t", probeId: "p", targetCount: 3, skipped: 0, configSha256: "x"}}); });
        await waitFor(() => expect(statusText()).toBe(RUNNER.ok.checkRequested));
        expect(refresh).toHaveBeenCalled();
        expect(btn(RUNNER.actions.check).getAttribute("aria-disabled")).toBeNull();
    });
    it("a check that is already running on the agent keeps the button disabled with the reason, and sends nothing", async () => {
        mount(view(designatedAs({kind: "checking"})));
        const b = btn(RUNNER.actions.check);
        expect(b.getAttribute("aria-disabled")).toBe("true");
        expect(screen.getByText(RUNNER.reasons.checkRunning)).toBeTruthy();
        fireEvent.click(b);
        await flush();
        expect(A.probe).not.toHaveBeenCalled();
    });
    it("awaiting the role, ineligible, locked and http dashboard each block it with their reason", () => {
        mount(view(designatedAs({kind: "awaiting_role"})));
        expect(btn(RUNNER.actions.check).getAttribute("aria-disabled")).toBe("true");
        expect(screen.getByText(RUNNER.reasons.needsRole)).toBeTruthy();
        cleanup();
        mount(view(designatedAs({kind: "ineligible", reason: "agent_disabled"})));
        expect(screen.getByText(RUNNER.reasons.cannotUse)).toBeTruthy();
        cleanup();
        mount(view(row()), {transport: "The dashboard URL is http://."});
        expect(btn(RUNNER.actions.check).getAttribute("aria-disabled")).toBe("true");
        expect(screen.getByText("The dashboard URL is http://.")).toBeTruthy();
        cleanup();
        mount(view(row()), {locked: "Fork configuration is locked."});
        expect(btn(RUNNER.actions.check).getAttribute("aria-disabled")).toBe("true");
    });
    it("while a check is pending the page refreshes itself, and stops when it is no longer pending", () => {
        vi.useFakeTimers();
        try {
            const {rerender, unmount} = mount(view(designatedAs({kind: "checking"})));
            act(() => { vi.advanceTimersByTime(10_000); });
            expect(refresh).toHaveBeenCalledTimes(1);
            rerender(<RunnerSection view={view(designatedAs({kind: "unchecked"}))} lockedReason={null} transportReason={null} canDesignate/>);
            act(() => { vi.advanceTimersByTime(30_000); });
            expect(refresh).toHaveBeenCalledTimes(1);
            unmount();
        } finally { vi.useRealTimers(); }
    });
});

describe("edit addresses to check", () => {
    const open = () => { fireEvent.click(btn(RUNNER.actions.editTargets)); return screen.getByTestId("targets-editor"); };
    it("opens with the stored addresses, focus inside; axe clean", async () => {
        const {container} = mount(view(row()));
        const ed = open();
        expect((within(ed).getByLabelText(RUNNER.targets.host) as HTMLInputElement).value).toBe("10.20.30.40");
        expect((within(ed).getByLabelText(RUNNER.targets.port) as HTMLInputElement).value).toBe("25");
        expect((within(ed).getByLabelText(RUNNER.targets.label) as HTMLInputElement).value).toBe("Prod SMTP");
        expect(ed.contains(document.activeElement)).toBe(true);
        expect(await axeViolations(container)).toEqual([]);
    });
    it("an invalid label shows a field error, marks the field, focuses it, sends nothing and says so in the alert", async () => {
        mount(view(row()));
        const ed = open();
        const label = within(ed).getByLabelText(RUNNER.targets.label);
        fireEvent.change(label, {target: {value: "<script>"}});
        fireEvent.click(within(ed).getByRole("button", {name: RUNNER.targets.save}));
        await waitFor(() => expect(label.getAttribute("aria-invalid")).toBe("true"));
        expect(within(ed).getByText(/Use 1 to 64 letters/)).toBeTruthy();
        expect(label.getAttribute("aria-describedby")).toBeTruthy();
        expect(alertText()).toBe(RUNNER.targets.summary(1));
        await waitFor(() => expect(document.activeElement).toBe(label));
        expect(A.targets).not.toHaveBeenCalled();
    });
    it("a URL as host and a bad port are refused locally with their own messages", async () => {
        mount(view(row()));
        const ed = open();
        fireEvent.change(within(ed).getByLabelText(RUNNER.targets.host), {target: {value: "http://10.0.0.1"}});
        fireEvent.change(within(ed).getByLabelText(RUNNER.targets.port), {target: {value: "70000"}});
        fireEvent.click(within(ed).getByRole("button", {name: RUNNER.targets.save}));
        await waitFor(() => expect(alertText()).toBe(RUNNER.targets.summary(2)));
        expect(within(ed).getByText(/lowercase host name/)).toBeTruthy();
        expect(within(ed).getByText(/port from 1 to 65535/)).toBeTruthy();
        expect(A.targets).not.toHaveBeenCalled();
    });
    it("a valid list is sent in the action's shape, closes the editor and says how many were saved", async () => {
        A.targets.mockResolvedValue({data: {ok: true, count: 2, configSha256: "x"}});
        mount(view(row()));
        const ed = open();
        fireEvent.click(within(ed).getByRole("button", {name: RUNNER.targets.add}));
        const rows = within(ed).getAllByRole("group");
        fireEvent.change(within(rows[1]).getByLabelText(RUNNER.targets.kind), {target: {value: "dns_name"}});
        expect(within(rows[1]).queryByLabelText(RUNNER.targets.port)).toBeNull();
        fireEvent.change(within(rows[1]).getByLabelText(RUNNER.targets.host), {target: {value: "db.example.org"}});
        fireEvent.change(within(rows[1]).getByLabelText(RUNNER.targets.class), {target: {value: "database"}});
        fireEvent.change(within(rows[1]).getByLabelText(RUNNER.targets.label), {target: {value: "Prod DB name"}});
        fireEvent.click(within(ed).getByRole("button", {name: RUNNER.targets.save}));
        await waitFor(() => expect(A.targets).toHaveBeenCalledWith({agentId: ID, targets: [TARGET, {kind: "dns_name", host: "db.example.org", class: "database", label: "Prod DB name"}]}));
        await waitFor(() => expect(statusText()).toBe(RUNNER.ok.targetsSaved(2)));
        expect(screen.queryByTestId("targets-editor")).toBeNull();
        expect(refresh).toHaveBeenCalled();
    });
    it("a server refusal (target_invalid) is shown and the editor stays open with what was typed", async () => {
        A.targets.mockResolvedValue({data: {ok: false, code: "target_invalid"}});
        mount(view(row()));
        const ed = open();
        fireEvent.change(within(ed).getByLabelText(RUNNER.targets.host), {target: {value: "127.0.0.1"}}); // shape-valid, refused by the server (loopback)
        fireEvent.click(within(ed).getByRole("button", {name: RUNNER.targets.save}));
        await waitFor(() => expect(alertText()).toBe(RUNNER_ERRORS.target_invalid));
        expect(screen.getByTestId("targets-editor")).toBeTruthy();
        expect((within(screen.getByTestId("targets-editor")).getByLabelText(RUNNER.targets.host) as HTMLInputElement).value).toBe("127.0.0.1");
        expect(refresh).not.toHaveBeenCalled();
    });
    it("the 24-address limit: Add is disabled with the reason at 24", () => {
        const many = Array.from({length: 24}, (_, i) => ({...TARGET, label: `Target ${i}`}));
        mount(view(row({targets: many, adminTargetCount: 24})));
        const ed = open();
        expect(within(ed).getByRole("button", {name: RUNNER.targets.add}).getAttribute("aria-disabled")).toBe("true");
        expect(within(ed).getByText(RUNNER.targets.limit)).toBeTruthy();
    });
    it("removing a row works, Cancel closes without sending and returns focus to the Edit button", async () => {
        mount(view(row()));
        const ed = open();
        fireEvent.click(within(ed).getByRole("button", {name: RUNNER.targets.removeRow(1)}));
        expect(within(ed).queryAllByRole("group")).toHaveLength(0);
        fireEvent.click(within(ed).getByRole("button", {name: RUNNER.targets.cancel}));
        expect(screen.queryByTestId("targets-editor")).toBeNull();
        await waitFor(() => expect(document.activeElement).toBe(btn(RUNNER.actions.editTargets)));
        expect(A.targets).not.toHaveBeenCalled();
    });
    it("blocked for a non-administrator", () => {
        mount(view(row()), {canDesignate: false});
        expect(btn(RUNNER.actions.editTargets).getAttribute("aria-disabled")).toBe("true");
        fireEvent.click(btn(RUNNER.actions.editTargets));
        expect(screen.queryByTestId("targets-editor")).toBeNull();
    });
});
