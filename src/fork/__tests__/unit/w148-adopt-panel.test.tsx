// @vitest-environment jsdom
import {act, cleanup, fireEvent, render, screen, within} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {axeViolations} from "@/fork/__tests__/axe";
import type {AdoptPreview} from "@/fork/restore-run/adopt";
import type {RestoreRunView} from "@/fork/restore-run/view";
import {ADOPT, ADOPT_REASON_TEXT} from "@/fork/ui/recovery/labels";

const RUN = "0b7e1c1e-7f3a-4b6e-9a40-bbbbbbbbbbbb";
const TARGET = "0b7e1c1e-7f3a-4b6e-9a40-cccccccccccc";
const h = vi.hoisted(() => ({preview: vi.fn(), adopt: vi.fn(), get: vi.fn()}));
vi.mock("next/navigation", () => ({useRouter: () => ({refresh: vi.fn(), push: vi.fn()})}));
vi.mock("@/fork/actions/restore-run.action", () => ({
    previewAdoptionAction: (...a: unknown[]) => h.preview(...a), adoptRestoredStackAction: (...a: unknown[]) => h.adopt(...a),
    getRestoreRunViewAction: (...a: unknown[]) => h.get(...a), approveRestorePolicyAction: vi.fn(), cancelRestoreRunAction: vi.fn(), cleanupRestoreRunAction: vi.fn(),
}));

import {RunView} from "@/fork/ui/recovery/run-view.client";
import {StatusAnnouncer} from "@/fork/ui/status-announcer";

const now = new Date();
const HOSTILE = "<img src=x onerror=alert(1)>‮gnp.exe";
const view = (adoption: RestoreRunView["adoption"], o: Partial<RestoreRunView> = {}): RestoreRunView => ({
    id: RUN, planId: "0b7e1c1e-7f3a-4b6e-9a40-aaaaaaaaaaaa", planHash: "h".repeat(64), stackId: "0b7e1c1e-7f3a-4b6e-9a40-111111111111", rpSequence: 8, targetAgentName: "new-host", targetProject: "notes", purpose: "restore", mode: "new_stack",
    state: "succeeded", reason: null, failedStep: null, verification: "started", createdAt: now.toISOString(), deadlineAt: now.toISOString(), finishedAt: now.toISOString(), cancelRequested: false,
    steps: [], awaiting: null, services: [], overrides: {applicable: false, missingRequired: 0, frozen: false}, cleanup: null, nextSteps: ["reattach_backups"], trigger: "manual", integrity: null, wipe: null, settleProbe: null, adoption, ...o,
});
const AVAILABLE = {state: "available" as const, reason: null, targetStackId: TARGET, allowed: true};
const PREVIEW = (o: Partial<AdoptPreview> = {}): AdoptPreview => ({
    targetStackId: TARGET, targetStackName: "notes", agentName: "new-host", verification: "started",
    sources: [{role: "compose", name: "compose: /srv/restore/notes"}, {role: "volume", name: "volume: notes_data"}, {role: "db", name: "db: db"}],
    schedule: {preset: "daily", timezone: "Europe/Berlin"}, keepLast: 5, channels: 2,
    notCarried: {keys: [], databases: [], manual: 0, accepted: 0, stop: 0}, needsPassword: [], dockerConfirmed: true, ...o,
});
const ui = (v: RestoreRunView, locked = false) => render(<StatusAnnouncer><RunView initial={v} appName="notes" canExecute canApproveProduction locked={locked} serverNowIso={now.toISOString()}/></StatusAnnouncer>);
const click = async (el: Element) => { await act(async () => { fireEvent.click(el); }); };
const openPreview = async (p: AdoptPreview = PREVIEW()) => { h.preview.mockResolvedValue({data: {ok: true, preview: p}}); await click(screen.getByTestId("adopt-review")); };
const confirm = async () => { await click(screen.getByTestId("adopt-button")); await click(within(screen.getByRole("alertdialog")).getByRole("button", {name: ADOPT.confirm})); };
const FORBIDDEN_COPY = /restore-tested|\btested\b|data verified|\bhealthy\b|adopted/i;

beforeEach(() => { for (const f of [h.preview, h.adopt, h.get]) f.mockReset(); });
afterEach(() => { cleanup(); });

describe("#148 Protect this stack again (run page panel)", () => {
    it("no adoption field (older server) or a failed run ⇒ no panel; the manual next steps stay", () => {
        ui(view(undefined));
        expect(screen.queryByTestId("adopt-panel")).toBeNull();
        expect(screen.getByTestId("run-next").querySelector("a")?.getAttribute("href")).toBe("/dashboard/stacks");
        cleanup();
        ui(view(AVAILABLE, {state: "failed", reason: "stale", nextSteps: []}));
        expect(screen.queryByTestId("adopt-panel")).toBeNull();
    });
    it("available: nothing is called before the user asks; review loads the preview (what, where, schedule, retention, channels, what was checked, old sources kept); axe clean", async () => {
        const {container} = ui(view(AVAILABLE));
        expect(h.preview).not.toHaveBeenCalled();
        expect(screen.getByTestId("adopt-manual").textContent).toContain("Part 5");
        await openPreview();
        expect(h.preview).toHaveBeenCalledWith({runId: RUN});
        const p = screen.getByTestId("adopt-preview");
        expect([...screen.getByTestId("adopt-sources").querySelectorAll("li")].map((l) => l.textContent)).toEqual(["compose: /srv/restore/notes", "volume: notes_data", "db: db"]);
        expect(p.textContent).toContain("Schedule carried over: daily (Europe/Berlin).");
        expect(p.textContent).toContain("keeps the last 5 backups");
        expect(p.textContent).toContain("2 storage channels");
        expect(p.textContent).toContain(ADOPT.checkStarted);
        expect(screen.getByTestId("adopt-old-kept").textContent).toBe(ADOPT.oldKept);
        expect(screen.queryByTestId("adopt-not-carried")).toBeNull();
        expect(h.adopt).not.toHaveBeenCalled();
        expect(container.textContent).not.toMatch(FORBIDDEN_COPY);
        expect(await axeViolations(container)).toEqual([]);
    });
    it("verified_by_probe says what the probe looked at and that the data was not checked", async () => {
        ui(view(AVAILABLE, {verification: "verified_by_probe", settleProbe: {status: "confirmed", settleSeconds: 30, services: [], missing: [], ignored: 0, truncated: false, reason: null, hasResult: true}}));
        await openPreview(PREVIEW({verification: "verified_by_probe"}));
        expect(screen.getByTestId("adopt-preview").textContent).toContain(ADOPT.checkProbe(30));
        expect(screen.getByTestId("adopt-preview").textContent).toContain("Your data was not checked");
    });
    it("confirm dialog says how many sources, which machine, and that old sources are not deleted; Cancel calls nothing; Confirm calls the real action once and shows the server's result", async () => {
        const {container} = ui(view(AVAILABLE));
        await openPreview();
        await click(screen.getByTestId("adopt-button"));
        const dlg = screen.getByRole("alertdialog");
        expect(dlg.textContent).toContain(ADOPT.confirmBody(3, "new-host"));
        expect(dlg.textContent).toContain(ADOPT.oldKept);
        await click(within(dlg).getByRole("button", {name: "Cancel"}));
        expect(h.adopt).not.toHaveBeenCalled();
        h.adopt.mockResolvedValue({data: {ok: true, targetStackId: TARGET, created: 3, updated: 0, unchanged: 0, deferred: 1, nextRun: "2026-12-06T01:30:00.000Z"}});
        await confirm();
        expect(h.adopt).toHaveBeenCalledTimes(1);
        expect(h.adopt).toHaveBeenCalledWith({runId: RUN, secrets: {}});
        const done = screen.getByTestId("adopt-done");
        expect(done.textContent).toContain(ADOPT.done("new-host"));
        expect(done.textContent).toContain("Next scheduled backup: 2026-12-06 01:30 UTC.");
        expect(done.textContent).toContain(ADOPT.deferred(1));
        expect(done.querySelector("a")?.getAttribute("href")).toBe(`/dashboard/stacks/${TARGET}`);
        expect(container.textContent).not.toMatch(FORBIDDEN_COPY);
        expect(await axeViolations(container)).toEqual([]);
    });
    it("a refusal shows its fixed sentence in an alert, never a raw code or server text; an unknown code and a transport error get the generic sentence", async () => {
        ui(view(AVAILABLE));
        await openPreview();
        h.adopt.mockResolvedValue({data: {ok: false, code: "refused", reason: "channels_unavailable", message: "SERVER SAYS boom"}});
        await confirm();
        expect(screen.getByTestId("adopt-error").textContent).toBe(ADOPT_REASON_TEXT.channels_unavailable);
        expect(document.body.textContent).not.toContain("SERVER SAYS");
        expect(document.body.textContent).not.toContain("channels_unavailable");
        h.adopt.mockResolvedValue({data: {ok: false, code: "refused", reason: "agent said: <b>x</b>"}});
        await confirm();
        expect(screen.getByTestId("adopt-error").textContent).toBe(ADOPT_REASON_TEXT.failed);
        h.adopt.mockRejectedValue(new Error("network"));
        await confirm();
        expect(screen.getByTestId("adopt-error").textContent).toBe(ADOPT_REASON_TEXT.failed);
        expect(screen.queryByTestId("adopt-done")).toBeNull();
    });
    it("a preview refusal (e.g. not synced yet) is shown as its sentence; nothing else is offered", async () => {
        ui(view(AVAILABLE));
        h.preview.mockResolvedValue({data: {ok: false, code: "refused", reason: "target_stack_not_found"}});
        await click(screen.getByTestId("adopt-review"));
        expect(screen.getByTestId("adopt-error").textContent).toBe(ADOPT_REASON_TEXT.target_stack_not_found);
        expect(screen.queryByTestId("adopt-button")).toBeNull();
    });
    it("DB passwords: write-only fields, sent once with the action, then cleared; never in the page text", async () => {
        ui(view(AVAILABLE));
        await openPreview(PREVIEW({needsPassword: ["db"]}));
        const field = screen.getByLabelText(/Password for db/) as HTMLInputElement;
        expect(field.type).toBe("password");
        fireEvent.change(field, {target: {value: "s3cret-PW"}});
        h.adopt.mockResolvedValue({data: {ok: false, code: "refused", reason: "secret_required", services: ["db"]}});
        await confirm();
        expect(h.adopt).toHaveBeenCalledWith({runId: RUN, secrets: {db: "s3cret-PW"}});
        expect(field.value).toBe("");
        expect(document.body.textContent).not.toContain("s3cret-PW");
    });
    it("untrusted names (stack, sources, services, kept-out keys) render as text only, never as markup", async () => {
        const {container} = ui(view(AVAILABLE));
        await openPreview(PREVIEW({targetStackName: HOSTILE, sources: [{role: "volume", name: HOSTILE}], needsPassword: [], notCarried: {keys: [`dir:${HOSTILE}`], databases: [HOSTILE], manual: 1, accepted: 2, stop: 0}}));
        expect(container.querySelector("img")).toBeNull();
        expect(screen.getByTestId("adopt-target").textContent).toBe(HOSTILE);
        const nc = screen.getByTestId("adopt-not-carried").textContent ?? "";
        expect(nc).toContain(HOSTILE);
        expect(nc).toContain("1 manual folder");
        expect(nc).toContain("2 accepted gaps");
        expect(await axeViolations(container)).toEqual([]);
    });
    it("protected: says so with a link to the stack, no button; unavailable: the reason sentence + the manual way, no button; axe clean", async () => {
        const {container, unmount} = ui(view({state: "protected", reason: null, targetStackId: TARGET, allowed: true}));
        expect(screen.getByTestId("adopt-protected").textContent).toContain(ADOPT.protectedNow("new-host"));
        expect(screen.getByTestId("adopt-protected").querySelector("a")?.getAttribute("href")).toBe(`/dashboard/stacks/${TARGET}`);
        expect(screen.queryByTestId("adopt-review")).toBeNull();
        expect(await axeViolations(container)).toEqual([]);
        unmount();
        const r = ui(view({state: "unavailable", reason: "source_not_protected", targetStackId: null, allowed: true}));
        expect(screen.getByTestId("adopt-unavailable").textContent).toContain(ADOPT_REASON_TEXT.source_not_protected);
        expect(screen.getByTestId("adopt-manual")).toBeTruthy();
        expect(screen.queryByTestId("adopt-review")).toBeNull();
        expect(await axeViolations(r.container)).toEqual([]);
    });
    it("not a system administrator, or config locked: the button is aria-disabled with the visible reason and calls nothing", async () => {
        const {unmount} = ui(view({...AVAILABLE, allowed: false}));
        const b = screen.getByTestId("adopt-review");
        expect(b.getAttribute("aria-disabled")).toBe("true");
        expect(document.body.textContent).toContain(ADOPT_REASON_TEXT.forbidden);
        await click(b);
        expect(h.preview).not.toHaveBeenCalled();
        unmount();
        ui(view(AVAILABLE), true);
        await click(screen.getByTestId("adopt-review"));
        expect(h.preview).not.toHaveBeenCalled();
        expect(document.body.textContent).toContain(ADOPT_REASON_TEXT.locked);
    });
    it("every adopt sentence is honest (no 'tested', 'healthy', 'data verified', 'adopted')", () => {
        const all: string[] = [...Object.values(ADOPT_REASON_TEXT)];
        for (const v of Object.values(ADOPT)) all.push(typeof v === "function" ? String((v as (...a: unknown[]) => unknown)(...(v.length === 1 && /keys|svcs/.test(String(v)) ? [["k"]] : [3, "m"]))) : v);
        all.push(ADOPT.notCarriedKeys(["k"]), ADOPT.notCarriedDb(["d"]), ADOPT.schedule("daily", "UTC"));
        for (const t of all) expect(t, t).not.toMatch(FORBIDDEN_COPY);
    });
});
