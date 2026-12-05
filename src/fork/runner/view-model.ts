import {RUNNER_PRECHECK_MAX_AGE_MS} from "@/fork/mirror/vocab";
import type {RunnerIsolation} from "./evaluate";
import {parseAdminTargets, type AdminTarget} from "./targets";
import type {TargetClass} from "./vocab";

/**
 * Pure read model of the runner panel (#202). NO database, NO secrets: `toRunnerRow` copies NAMED fields only, so a caller that spreads a whole DB row into it (credential hashes, task
 * keys, envelopes, payloads, task results, the resolved `last_probe_targets`) still leaks nothing. The state comes from ONE function, `deriveRunnerState`, over facts the service already
 * evaluated (`assertRunnerTarget` + `runnerIsolation`); it never invents an isolation verdict of its own.
 */
export const RUNNER_UI_MAX_AGE_MS = RUNNER_PRECHECK_MAX_AGE_MS;

/** `ok` or the first reason `assertRunnerTarget` refused. */
export type RunnerEligibility = "ok" | "not_a_runner" | "not_enrolled" | "agent_disabled" | "not_attested" | "agent_mapped_to_environment" | "agent_has_databases";
export type IneligibleReason = "not_enrolled" | "agent_disabled" | "agent_mapped_to_environment" | "agent_has_databases";

export type RunnerUiState =
    | {kind: "not_runner"}
    | {kind: "awaiting_role"}
    | {kind: "ineligible"; reason: IneligibleReason}
    | {kind: "unchecked"}
    | {kind: "checking"}
    | {kind: "isolated"; probedAt: string; unreachableCount: number}
    | {kind: "not_isolated"; probedAt: string | null; reachedClasses: TargetClass[]}
    | {kind: "check_failed"}
    | {kind: "out_of_date"; reason: "stale" | "targets_changed"};

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function deriveRunnerState(i: {designated: boolean; eligibility: RunnerEligibility; isolation: RunnerIsolation | null}): RunnerUiState {
    if (!i.designated) return {kind: "not_runner"};
    switch (i.eligibility) {
        case "not_a_runner": return {kind: "not_runner"};
        case "not_attested": return {kind: "awaiting_role"};
        case "not_enrolled": case "agent_disabled": case "agent_mapped_to_environment": case "agent_has_databases": return {kind: "ineligible", reason: i.eligibility};
        case "ok": break;
        default: { const _x: never = i.eligibility; return _x; }
    }
    const s = i.isolation;
    if (!s) return {kind: "unchecked"};
    switch (s.state) {
        case "isolated": return {kind: "isolated", probedAt: s.probedAt.toISOString(), unreachableCount: s.targetCount};
        case "not_isolated": return {kind: "not_isolated", probedAt: iso(s.probedAt), reachedClasses: [...new Set(s.reachable.map((r) => r.class))].sort()};
        case "unknown":
            switch (s.reason) {
                case "never_probed": return {kind: "unchecked"};
                case "probe_pending": return {kind: "checking"};
                case "probe_failed": case "inconclusive": case "result_invalid": return {kind: "check_failed"};
                case "stale": case "targets_changed": return {kind: "out_of_date", reason: s.reason};
                case "not_attested": return {kind: "awaiting_role"};
                case "not_a_runner": return {kind: "not_runner"};
                default: { const _x: never = s.reason; return _x; }
            }
    }
}

export type RunnerTargetDto = {kind: AdminTarget["kind"]; host: string; port?: number; class: AdminTarget["class"]; label: string};
export type RunnerRow = {agentId: string; name: string; enrolled: boolean; designated: boolean; designatedAt: string | null; state: RunnerUiState; targets: RunnerTargetDto[]; adminTargetCount: number};
export type RunnerView = {agents: RunnerRow[]};

export type RunnerRowInput = {agentId: string; name: string; enrolled: boolean; designatedAt: Date | null; probeTargets: unknown; eligibility: RunnerEligibility; isolation: RunnerIsolation | null};

export function toRunnerRow(r: RunnerRowInput): RunnerRow {
    const parsed = parseAdminTargets(r.probeTargets);
    const admin = Array.isArray(parsed) ? parsed : [];
    const designated = r.designatedAt !== null;
    return {
        agentId: r.agentId, name: r.name, enrolled: r.enrolled, designated, designatedAt: iso(r.designatedAt),
        state: deriveRunnerState({designated, eligibility: r.eligibility, isolation: r.isolation}),
        targets: admin.map((t) => ({kind: t.kind, host: t.host, ...(t.port !== undefined ? {port: t.port} : {}), class: t.class, label: t.label})),
        adminTargetCount: admin.length,
    };
}
