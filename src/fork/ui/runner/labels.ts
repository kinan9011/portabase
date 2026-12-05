import type {RunnerRefusal} from "@/fork/runner/service";
import type {IneligibleReason, RunnerUiState} from "@/fork/runner/view-model";
import type {Tone} from "@/fork/ui/tone";
import type {TargetClass} from "@/fork/runner/vocab";

/**
 * Controlled copy of the mirror-runner panel (#202, ADR-008). A NEW file on purpose: `src/fork/ui/labels.ts` is shared. Plain sentences. This panel reports what one isolation check
 * measured, at one time; it never says a runner is safe, ready, secure or protected (a test fails if it does). Pure module (client components import it).
 */
const when = (iso: string | null) => (iso ? new Date(iso).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "time unknown");
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const RUNNER = {
    title: "Mirror runners",
    intro: "A mirror runner is a dedicated host that runs test mirrors. An isolation check asks the runner to try to reach your production, mail, webhook and DNS addresses and reports what it could reach. It describes one check at one time.",
    empty: "No enrolled agents yet. Enrol an agent above first.",
    password: "Your account password",
    passwordHelp: "Needed to designate a runner.",
    classes: {dashboard: "dashboard", arcane: "Arcane", database: "database", smtp: "mail server", webhook: "webhook", storage: "storage", dns: "DNS", custom: "custom address"} as Record<TargetClass, string>,
    fields: {lastCheck: "Last check", targets: "Addresses to check", noTargets: "none set", designated: "Designated"},
    actions: {designate: "Designate as runner", remove: "Remove runner role", check: "Run isolation check", editTargets: "Edit addresses to check", working: "Working…", checking: "Checking…"},
    reasons: {
        notAdmin: "Only a system administrator can designate a runner.",
        notEnrolled: "Enrol this agent first.",
        checkRunning: "An isolation check is already running for this runner.",
        needsRole: "The agent must report the runner role first.",
        cannotUse: "Fix what is listed above first.",
        noTargets: "No addresses to check are set. Test mirrors need at least one before they can start.",
    },
    ok: {designated: "Designated. The agent now has to report the runner role.", removed: "Runner role removed.", checkRequested: "Isolation check requested. The agent picks it up on its next poll; this page refreshes while it runs.", targetsSaved: (n: number) => `Saved ${plural(n, "address", "addresses")} to check. Run the isolation check again.`},
    confirm: {remove: {title: "Remove the runner role?", body: "This agent stops being a mirror runner. It is refused while the runner still hosts test mirrors.", button: "Remove runner role"}},
    targets: {
        title: "Addresses to check",
        help: "The dashboard and Arcane addresses and a DNS test name are added automatically. Add the production database, mail, webhook, storage and DNS addresses this runner must not be able to reach.",
        kind: "Check type", kinds: {tcp: "Connect to IP or host and port", dns_tcp: "Resolver IP and port", dns_name: "Resolve a name"},
        host: "IP address or host name", port: "Port", class: "What is it", label: "Name",
        add: "Add address", removeRowText: "Remove", removeRow: (n: number) => `Remove address ${n}`, save: "Save addresses", cancel: "Cancel", limit: "The limit of 24 addresses is reached.",
        row: (n: number) => `Address ${n}`, summary: (n: number) => `${plural(n, "error", "errors")} in the addresses. Fix them and save again.`,
    },
    refused: "The request was refused.",
    unreachable: "The request could not be completed. Try again.",
} as const;

const INELIGIBLE: Record<IneligibleReason, string> = {
    not_enrolled: "The enrolment of this agent is revoked or missing, so it cannot be used as a runner.",
    agent_disabled: "The channel of this agent is switched off, so it cannot be used as a runner.",
    agent_mapped_to_environment: "This agent is mapped to an Arcane environment. A runner is a dedicated host.",
    agent_has_databases: "This agent has databases assigned to it. A runner is a dedicated host that holds nothing else.",
};

export type StateText = {label: string; detail: string; tone: Tone; busy?: boolean};

/** The one place a state becomes words. Exhaustive: tsc fails when a state is added without copy. */
export function stateText(s: RunnerUiState): StateText {
    switch (s.kind) {
        case "not_runner": return {label: "Not a runner", detail: "This agent is not a mirror runner. A runner is a dedicated host that holds no other databases.", tone: "neutral"};
        case "awaiting_role": return {label: "Designated, waiting for the agent to report the role", detail: "Start the agent with FORK_HOST_ROLE=runner so it reports the role. No check can run until it does.", tone: "warning"};
        case "ineligible": return {label: "Designated, cannot be used", detail: INELIGIBLE[s.reason], tone: "warning"};
        case "unchecked": return {label: "Isolation not checked yet", detail: "No isolation check has run for this runner. Run one to see which addresses it can reach.", tone: "neutral"};
        case "checking": return {label: "Checking", detail: "The agent is running the isolation check. This page refreshes while it runs.", tone: "active", busy: true};
        case "isolated": return {label: `Isolated, could not reach ${plural(s.unreachableCount, "target", "targets")} (${when(s.probedAt)})`, detail: "This is the result of one check at that time. Run it again after any firewall or network change.", tone: "success"};
        case "not_isolated": return {label: `Not isolated, reached: ${s.reachedClasses.map((c) => RUNNER.classes[c]).sort().join(", ")}`, detail: `The runner could reach addresses of these kinds${s.probedAt ? ` (${when(s.probedAt)})` : ""}. Fix its firewall, then run the check again.`, tone: "danger"};
        case "check_failed": return {label: "Check failed", detail: "The last check did not give a usable answer. Run it again.", tone: "warning"};
        case "out_of_date": return {label: "Out of date", detail: s.reason === "stale" ? "The last check is more than 24 hours old. Run it again." : "The addresses to check changed after the last check. Run it again.", tone: "warning"};
    }
}

/** Every code a runner action can return (service + gate + step-up + probe start). The record type makes tsc fail when a code is added without a sentence. */
export const RUNNER_ERRORS: Record<RunnerRefusal["code"], string> = {
    forbidden: "You are not allowed to do this. Only a system administrator can manage runners.",
    locked: "Fork configuration is locked or switched off.",
    mirrors_disabled: "Test mirrors are not enabled on this installation.",
    rate_limited: "Too many attempts. Try again in a moment.",
    invalid_input: "Check the values you entered.",
    step_up_failed: "The password is not correct.",
    no_password: "This account has no password, so it cannot confirm this action.",
    not_found: "This agent does not exist.",
    not_enrolled: "This agent is not enrolled for the agent channel.",
    agent_disabled: "The channel of this agent is switched off.",
    agent_mapped_to_environment: "This agent is mapped to an Arcane environment, so it cannot be a runner. A runner is a dedicated host.",
    agent_has_databases: "This agent has databases assigned to it, so it cannot be a runner. A runner is a dedicated host that holds nothing else.",
    already_designated: "This agent is already a mirror runner.",
    not_a_runner: "This agent is not designated as a mirror runner.",
    not_attested: "The agent has not reported the runner role yet. Start it with FORK_HOST_ROLE=runner.",
    probe_in_progress: "An isolation check is already running for this runner.",
    target_invalid: "One of the addresses is not valid. Loopback, link-local and multicast addresses, URLs and user names are refused.",
    too_many_targets: "There are too many addresses to check.",
    signing_unavailable: "The dashboard signing key is not available.",
    insecure_transport: "The dashboard URL is http://. Agent tasks need https: put the dashboard behind TLS first.",
    invalid_url: "The dashboard URL is not valid.",
    mirrors_exist: "This runner still hosts test mirrors. Delete them first.",
    already_enrolled: "This agent is already enrolled.",
    rotation_in_progress: "A credential rotation is still in progress for this agent.",
    already_pinned: "That key is already trusted by this agent.",
    pin_limit: "An agent can trust at most 8 keys.",
    pin_in_use: "That key signs this request.",
    not_pinned: "That key is not trusted by this agent.",
    last_pin: "An agent must keep at least one trusted key.",
    capability_missing: "This agent has not reported that it can do this yet.",
    invalid_key: "That is not an RSA public key (2048 to 8192 bits).",
};
