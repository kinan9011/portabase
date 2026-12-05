// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
import {act, cleanup, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {axeViolations} from "@/fork/__tests__/axe";
import {STACK_ID, w11Inventory, w11View} from "@/fork/__tests__/w11-fixtures";
import {SelectionSchema} from "@/fork/materialize/types";
import {ConfigureViewSchema, serviceNamedVolumes, type ConfigureView} from "@/fork/stack-policy/configure-view";
import {computePreview} from "@/fork/stack-policy/preview";
import {CONFIGURE} from "@/fork/ui/labels";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({useRouter: () => ({refresh}), notFound: () => { throw new Error("NEXT_NOT_FOUND"); }}));
const activateAction = vi.fn();
const previewAction = vi.fn();
vi.mock("@/fork/actions/stack-run.action", () => ({startStackRunAction: vi.fn(), cancelStackRunAction: vi.fn()}));
vi.mock("@/fork/actions/stack-schedule.action", () => ({updateStackScheduleAction: vi.fn()}));
vi.mock("@/fork/actions/stack-quiesce.action", () => ({previewQuiesceAction: vi.fn(), enableQuiesceAction: vi.fn(), disableQuiesceAction: vi.fn(), startQuiesceNowAction: vi.fn()}));
vi.mock("@/fork/actions/test-restore.action", () => ({setTestRestoreScheduleAction: vi.fn(), runTestRestoreNowAction: vi.fn(), wipeTestRestoreNowAction: vi.fn()}));
vi.mock("@/fork/actions/restore-plan.action", () => ({setStackPrivacyAction: vi.fn()}));
vi.mock("@/fork/actions/stack-policy.action", () => ({activateStackPolicyAction: (...a: unknown[]) => activateAction(...a), previewStackPolicyAction: (...a: unknown[]) => previewAction(...a)}));

import {StatusAnnouncer} from "@/fork/ui/status-announcer";
import {ConfigureForm} from "@/fork/ui/stacks/wizard/configure-form.client";

const T = CONFIGURE.consistency;
const inv = () => { const i = w11Inventory(); i.services[0] = {...i.services[0], database_hint: {engine: "sqlite", basis: "mount"}}; return i; };
/** The W11 view with the `web` service recognised as a sqlite app: its named volume `app_data` is detected from the inventory. */
const sqliteView = (selection: unknown = SelectionSchema.parse({})): ConfigureView => {
    const base = w11View();
    return ConfigureViewSchema.parse({
        ...base,
        databases: [{service: "web", engine: "sqlite", basis: "mount", mode: "sqlite", fields: [], secret: false, volumes: serviceNamedVolumes(inv(), "web")}],
        existing: {...base.existing, selection},
        preview: computePreview(inv(), SelectionSchema.parse(selection), [], []),
    });
};
const mount = (view: ConfigureView) => {
    const qc = new QueryClient({defaultOptions: {queries: {retry: false}, mutations: {retry: false}}});
    return render(<QueryClientProvider client={qc}><StatusAnnouncer><ConfigureForm view={view} locked={false}/></StatusAnnouncer></QueryClientProvider>);
};
beforeEach(() => {
    refresh.mockReset(); activateAction.mockReset(); previewAction.mockReset();
    previewAction.mockImplementation(async (i: {selection: unknown; acceptedExclusions: string[]}) => ({data: {ok: true, preview: computePreview(inv(), SelectionSchema.parse(i.selection), i.acceptedExclusions, [])}}));
});
afterEach(cleanup);
const block = () => within(screen.getByTestId("db-block"));
const pickSqlite = () => fireEvent.click(block().getByRole("radio", {name: T.sqlite}));

describe("#140 sqlite placement fields in the Configure form", () => {
    it("the detected volumes come from the inventory mounts of the service (named, adoptable, sorted)", () => {
        expect(serviceNamedVolumes(w11Inventory(), "web")).toEqual(["app_data"]);
        expect(serviceNamedVolumes(w11Inventory(), "nope")).toEqual([]);
    });
    it("default state: sqlite selected shows the path + two optional placement fields with a plain-words hint, labelled, no error text; axe clean", async () => {
        const {container} = mount(sqliteView());
        pickSqlite();
        const vol = block().getByLabelText(T.sqliteVolume) as HTMLInputElement;
        const rel = block().getByLabelText(T.sqliteRelPath) as HTMLInputElement;
        expect([vol.value, rel.value]).toEqual(["", ""]);
        expect(block().getByText(T.sqlitePlacementHint)).toBeTruthy();
        expect(document.getElementById(vol.getAttribute("aria-describedby")!)!.textContent).toBe(T.sqlitePlacementHint);
        expect(vol.getAttribute("aria-invalid")).toBeNull();
        expect(block().queryByText(T.sqliteVolumeError)).toBeNull();
        expect(await axeViolations(container)).toEqual([]);
    }, 30_000);
    it("a detected volume is only a SUGGESTION: shown with a button, nothing is filled or saved until the admin confirms; after Use the suggestion goes", () => {
        mount(sqliteView());
        pickSqlite();
        const sugg = screen.getByTestId("sqlite-volume-suggestion");
        expect(sugg.textContent).toContain(T.sqliteDetected("app_data"));
        expect((block().getByLabelText(T.sqliteVolume) as HTMLInputElement).value).toBe("");
        fireEvent.click(within(sugg).getByRole("button", {name: T.sqliteUse("app_data")}));
        expect((block().getByLabelText(T.sqliteVolume) as HTMLInputElement).value).toBe("app_data");
        expect(screen.queryByTestId("sqlite-volume-suggestion")).toBeNull();
        expect(activateAction).not.toHaveBeenCalled();
    });
    it("field errors: a half-set or invalid placement is marked aria-invalid with the plain-words error linked by aria-describedby; axe clean", async () => {
        const {container} = mount(sqliteView());
        pickSqlite();
        fireEvent.change(block().getByLabelText(T.sqliteRelPath), {target: {value: "../etc/passwd"}});
        const rel = block().getByLabelText(T.sqliteRelPath);
        const vol = block().getByLabelText(T.sqliteVolume);
        expect(rel.getAttribute("aria-invalid")).toBe("true");
        expect(vol.getAttribute("aria-invalid")).toBe("true"); // path given, no volume
        expect(document.getElementById(rel.getAttribute("aria-describedby")!.split(" ").pop()!)!.textContent).toBe(T.sqliteRelPathError);
        expect(block().getByText(T.sqliteVolumeError)).toBeTruthy();
        fireEvent.change(vol, {target: {value: "app_data"}});
        fireEvent.change(rel, {target: {value: "db/app.db"}});
        expect(rel.getAttribute("aria-invalid")).toBeNull();
        expect(vol.getAttribute("aria-invalid")).toBeNull();
        fireEvent.change(vol, {target: {value: "not_in_stack"}});
        expect(vol.getAttribute("aria-invalid")).toBe("true");
        expect(await axeViolations(container)).toEqual([]);
    }, 30_000);
    it("stored placement is shown, and Activate sends it in the strict selection (trimmed, only when set)", async () => {
        activateAction.mockResolvedValue({data: {ok: false, code: "refused", reason: "no_channel_selected", message: "x"}});
        mount(sqliteView(SelectionSchema.parse({databases: {web: {kind: "sqlite", path: "/srv/app/data/app.db", volume: "app_data", relative_path: "db/app.db"}}})));
        expect((block().getByLabelText(T.sqliteVolume) as HTMLInputElement).value).toBe("app_data");
        expect((block().getByLabelText(T.sqliteRelPath) as HTMLInputElement).value).toBe("db/app.db");
        fireEvent.change(block().getByLabelText(T.sqliteRelPath), {target: {value: "  other/app.db "}});
        fireEvent.click(screen.getByRole("checkbox", {name: /offsite/}));
        await act(async () => { fireEvent.click(screen.getByTestId("activate")); });
        await waitFor(() => expect(activateAction).toHaveBeenCalledTimes(1));
        expect(activateAction.mock.calls[0][0].selection.databases.web).toEqual({kind: "sqlite", path: "/srv/app/data/app.db", volume: "app_data", relative_path: "other/app.db"});
        expect(activateAction.mock.calls[0][0].stackId).toBe(STACK_ID);
    });
    it("a policy stored without placement round-trips without gaining the keys", async () => {
        activateAction.mockResolvedValue({data: {ok: false, code: "refused", reason: "x", message: "x"}});
        mount(sqliteView(SelectionSchema.parse({databases: {web: {kind: "sqlite", path: "/srv/app/data/app.db"}}})));
        fireEvent.click(screen.getByRole("checkbox", {name: /offsite/}));
        await act(async () => { fireEvent.click(screen.getByTestId("activate")); });
        await waitFor(() => expect(activateAction).toHaveBeenCalledTimes(1));
        expect(activateAction.mock.calls[0][0].selection.databases.web).toEqual({kind: "sqlite", path: "/srv/app/data/app.db"});
    });
});
