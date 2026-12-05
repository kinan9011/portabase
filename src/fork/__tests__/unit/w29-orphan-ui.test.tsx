// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
import {fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {beforeAll, beforeEach, describe, expect, it, vi} from "vitest";
import {axeViolations} from "@/fork/__tests__/axe";
import type {IntegrationsView} from "@/fork/arcane/integrations-view";

const h = vi.hoisted(() => ({refresh: vi.fn(), remove: vi.fn(), env: vi.fn()}));
vi.mock("next/navigation", () => ({useRouter: () => ({refresh: h.refresh})}));
vi.mock("@/fork/actions/arcane-connection.action", () => ({saveArcaneConnectionAction: vi.fn(), testArcaneConnectionAction: vi.fn(), rotateArcaneKeyAction: vi.fn(), disconnectArcaneAction: vi.fn()}));
vi.mock("@/fork/actions/arcane-environment.action", () => ({updateArcaneEnvironmentAction: h.env, removeOrphanArcaneEnvironmentAction: h.remove}));
vi.mock("@/fork/actions/sync.action", () => ({syncArcaneNowAction: vi.fn()}));

import {EnvironmentTable} from "@/fork/ui/integrations/environment-table";
import {IntegrationsViewClient} from "@/fork/ui/integrations/integrations-view.client";
import {ENVIRONMENT_COPY, REFUSAL_COPY} from "@/fork/ui/labels";

const ID = "11111111-1111-4111-8111-111111111111";
const GONE = "33333333-3333-4333-8333-333333333333";
const LIVE = "44444444-4444-4444-8444-444444444444";
const ENABLED_GONE = "55555555-5555-4555-8555-555555555555";
const env = (id: string, name: string, o: Record<string, unknown> = {}) => ({
    id, connectionId: ID, externalId: name, name, enabled: false, hostRole: "production" as const, agentId: null, agentName: null,
    lastSyncAt: null, lastSyncStatus: null, lastSyncErrorClass: null, lastSyncSummary: null, agentStatus: null, stacks: {found: 0, stale: 1, protectedCount: 0}, ...o,
});
const view = (): IntegrationsView => ({
    connection: {id: ID, name: "Arcane", baseUrl: "https://arcane.example.internal", healthStatus: "degraded", lastErrorClass: "partial", tlsInsecure: false, allowProjectsRead: false, pinnedApiVersion: "3.1.1", keyStored: true,
        lastCheckedAt: null, updatedAt: "2026-11-07T10:00:00.000Z", syncing: false, lastSyncAttemptAt: null, syncFailureStreak: 0, circuitOpenUntil: null},
    additionalConnections: 0,
    environments: [
        env(GONE, "old-local", {lastSyncStatus: "error", lastSyncErrorClass: "not_found"}),
        env(LIVE, "new-local", {lastSyncStatus: "ok"}),
        env(ENABLED_GONE, "still-on", {enabled: true, lastSyncStatus: "error", lastSyncErrorClass: "not_found"}),
    ] as IntegrationsView["environments"],
    agents: [],
});

beforeAll(() => {
    Object.assign(window.HTMLElement.prototype, {scrollIntoView: () => {}, hasPointerCapture: () => false, releasePointerCapture: () => {}, setPointerCapture: () => {}});
    (globalThis as {ResizeObserver?: unknown}).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
beforeEach(() => { vi.clearAllMocks(); });

const table = (p: {lockedReason?: string | null; onRemove?: (id: string) => void; removeError?: string | null} = {}) =>
    render(<EnvironmentTable view={view()} lockedReason={p.lockedReason ?? null} busyId={null} onChange={() => {}} onRemove={p.onRemove ?? (() => {})} removeError={p.removeError}/>);

describe("Remove orphan environment (#231): table + confirm", () => {
    it("offers Remove only on a disabled environment that Arcane no longer lists, with an accessible name", () => {
        table();
        expect(screen.getAllByRole("button", {name: /^Remove /}).map((b) => b.getAttribute("aria-label"))).toEqual(["Remove old-local"]);
        expect(screen.getByText(ENVIRONMENT_COPY.orphanHelp)).toBeTruthy();
    });
    it("no Remove button at all when the parent passes no handler", () => {
        render(<EnvironmentTable view={view()} lockedReason={null} busyId={null} onChange={() => {}}/>);
        expect(screen.queryByRole("button", {name: /^Remove /})).toBeNull();
    });
    it("opens a destructive confirm (Cancel focused first) that says what is kept; Cancel changes nothing", async () => {
        const onRemove = vi.fn();
        table({onRemove});
        fireEvent.click(screen.getByRole("button", {name: "Remove old-local"}));
        const dlg = await screen.findByRole("alertdialog");
        expect(within(dlg).getByText("Remove old-local?")).toBeTruthy();
        expect(dlg.textContent).toContain("backups and recovery points are kept");
        await waitFor(() => expect(document.activeElement).toBe(within(dlg).getByRole("button", {name: "Cancel"})));
        fireEvent.click(within(dlg).getByRole("button", {name: "Cancel"}));
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
        expect(onRemove).not.toHaveBeenCalled();
    });
    it("confirm calls onRemove with that row's id only", async () => {
        const onRemove = vi.fn();
        table({onRemove});
        fireEvent.click(screen.getByRole("button", {name: "Remove old-local"}));
        fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", {name: ENVIRONMENT_COPY.removeConfirm}));
        expect(onRemove).toHaveBeenCalledExactlyOnceWith(GONE);
    });
    it("locked: the button is aria-disabled, linked to the visible reason, and opens nothing", () => {
        const onRemove = vi.fn();
        table({lockedReason: "Fork configuration locked: self-check", onRemove});
        const b = screen.getByRole("button", {name: "Remove old-local"});
        expect(b.getAttribute("aria-disabled")).toBe("true");
        expect(document.getElementById(b.getAttribute("aria-describedby")!)?.textContent).toBe("Fork configuration locked: self-check");
        fireEvent.click(b);
        expect(screen.queryByRole("alertdialog")).toBeNull();
    });
    it("a server refusal is visible as an alert next to the table", () => {
        table({removeError: REFUSAL_COPY.protected_stacks});
        expect(screen.getByRole("alert").textContent).toBe(REFUSAL_COPY.protected_stacks);
    });
    it("axe clean: table, and the open dialog", async () => {
        const {container} = table({removeError: REFUSAL_COPY.not_orphaned});
        expect(await axeViolations(container)).toEqual([]);
        fireEvent.click(screen.getByRole("button", {name: "Remove old-local"}));
        expect(await axeViolations(await screen.findByRole("alertdialog"))).toEqual([]);
    });
});

describe("Remove orphan environment (#231): page wiring", () => {
    const renderPage = () => render(<QueryClientProvider client={new QueryClient({defaultOptions: {mutations: {retry: false}}})}><IntegrationsViewClient view={view()} lockedReason={null}/></QueryClientProvider>);
    const confirm = async () => {
        fireEvent.click(screen.getByRole("button", {name: "Remove old-local"}));
        fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", {name: ENVIRONMENT_COPY.removeConfirm}));
    };
    it("success: calls the server action with the id, refreshes server state, announces what was kept", async () => {
        h.remove.mockResolvedValue({data: {ok: true, removed: {environmentId: GONE, detachedStacks: 1}}});
        renderPage();
        await confirm();
        await waitFor(() => expect(h.remove).toHaveBeenCalledWith({environmentId: GONE}));
        await waitFor(() => expect(h.refresh).toHaveBeenCalled());
        await waitFor(() => expect(screen.getByRole("status").textContent).toContain(ENVIRONMENT_COPY.removed));
        expect(screen.queryByTestId("remove-error")).toBeNull();
    });
    it("refusal: the server's reason is shown as an alert and announced; nothing claims success", async () => {
        h.remove.mockResolvedValue({data: {ok: false, code: "protected_stacks", message: REFUSAL_COPY.protected_stacks}});
        renderPage();
        await confirm();
        expect((await screen.findByTestId("remove-error")).textContent).toBe(REFUSAL_COPY.protected_stacks);
        expect(screen.getByRole("status").textContent).toContain(`Not done: ${REFUSAL_COPY.protected_stacks}`);
        expect(screen.getByRole("status").textContent).not.toContain(ENVIRONMENT_COPY.removed);
    });
    it("transport failure: generic error shown, nothing claims success", async () => {
        h.remove.mockResolvedValue(undefined);
        renderPage();
        await confirm();
        expect((await screen.findByTestId("remove-error")).textContent).toBeTruthy();
        expect(screen.getByRole("status").textContent).not.toContain(ENVIRONMENT_COPY.removed);
    });
});
