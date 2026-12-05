// @vitest-environment jsdom
import {render} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {axeViolations} from "@/fork/__tests__/axe";
import type {RunnerView} from "@/fork/runner/view-model";

const h = vi.hoisted(() => ({user: null as null | {role: string}, load: vi.fn(), channel: vi.fn()}));
vi.mock("@/lib/auth/current-user", () => ({currentUser: async () => h.user}));
vi.mock("next/navigation", () => ({notFound: () => { throw new Error("NEXT_NOT_FOUND"); }, useRouter: () => ({refresh: () => {}})}));
vi.mock("@/fork/db/handle", () => ({appDb: async () => ({})}));
vi.mock("@/fork/keys", () => ({fileKeyProvider: {signing: async () => { throw new Error("no key"); }}}));
vi.mock("@/utils/get-server-url", () => ({getServerUrl: () => "https://dash.example.org"}));
vi.mock("@/fork/agent-channel/view", () => ({loadAgentChannelView: h.channel}));
vi.mock("@/fork/runner/view", () => ({loadRunnerView: h.load}));
vi.mock("@/fork/actions/agent-channel.action", () => ({
    enrolAgentAction: vi.fn(), requestAgentCredentialRotationAction: vi.fn(), revokeAgentEnrollmentAction: vi.fn(), setAgentChannelEnabledAction: vi.fn(), enqueueAgentTaskAction: vi.fn(),
    pinDashboardKeyAction: vi.fn(), unpinDashboardKeyAction: vi.fn(),
}));
vi.mock("@/fork/actions/runner.action", () => ({designateRunnerAction: vi.fn(), undesignateRunnerAction: vi.fn(), setRunnerTargetsAction: vi.fn(), requestRunnerProbeAction: vi.fn()}));

import AgentChannelPage from "../../../../app/(customer)/dashboard/(admin)/integrations/agent-channel/page";

const ID = "11111111-1111-4111-8111-111111111111";
const VIEW: RunnerView = {agents: [{agentId: ID, name: "edge-runner", enrolled: true, designated: false, designatedAt: null, state: {kind: "not_runner"}, targets: [], adminTargetCount: 0}]};
const mount = async () => render(await AgentChannelPage());
const env = (mirrors: boolean) => { process.env.FORK_ARCANE_ENABLED = "true"; process.env.FORK_MIRRORS_ENABLED = mirrors ? "true" : "false"; };

describe("agent-channel page: runner section gate (#202)", () => {
    beforeEach(async () => {
        h.user = {role: "admin"}; h.load.mockReset(); h.load.mockResolvedValue(VIEW); h.channel.mockReset(); h.channel.mockResolvedValue({signingKid: null, agents: []});
        (await import("@/fork/mode")).invalidateForkModeCache();
    });
    afterEach(() => { delete process.env.FORK_ARCANE_ENABLED; delete process.env.FORK_MIRRORS_ENABLED; });

    it("FORK_MIRRORS_ENABLED off: no runner section and the runner view is never loaded", async () => {
        env(false);
        const {container} = await mount();
        expect(container.querySelector('[data-testid="runner-section"]')).toBeNull();
        expect(container.textContent).not.toContain("Mirror runners");
        expect(h.load).not.toHaveBeenCalled();
    });
    it("FORK_MIRRORS_ENABLED on + system admin: the section renders with the loaded agents; axe clean", async () => {
        env(true);
        const {container} = await mount();
        expect(container.querySelector('[data-testid="runner-section"]')).not.toBeNull();
        expect(container.textContent).toContain("edge-runner");
        expect(container.textContent).toContain("Not a runner");
        expect(h.load).toHaveBeenCalledTimes(1);
        expect(await axeViolations(container)).toEqual([]);
    });
    it("a non-admin gets the existing refusal text, no section and no load, even with the flag on", async () => {
        env(true); h.user = {role: "user"};
        const {container} = await mount();
        expect(container.textContent).toContain("Only system administrators can manage the agent channel.");
        expect(container.querySelector('[data-testid="runner-section"]')).toBeNull();
        expect(h.load).not.toHaveBeenCalled();
        expect(h.channel).not.toHaveBeenCalled();
    });
});
