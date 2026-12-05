import type {RestoreRunView} from "@/fork/restore-run/view";
import {SETTLE, SETTLE_HEALTH, SETTLE_STATE} from "@/fork/ui/recovery/labels";
import {ToneBadge} from "@/fork/ui/tone-badge";
import type {Tone} from "@/fork/ui/tone";

type Probe = NonNullable<RestoreRunView["settleProbe"]>;
const MAX_NAMES_SHOWN = 64;

/** A closed-word lookup: an unknown value (never expected, the result is schema-checked) falls back to a neutral word instead of echoing agent text. */
const stateOf = (s: string): {label: string; tone: Tone} => (Object.hasOwn(SETTLE_STATE, s) ? SETTLE_STATE[s as keyof typeof SETTLE_STATE] : {label: "Unknown", tone: "neutral"});
const healthOf = (h: string): string => (Object.hasOwn(SETTLE_HEALTH, h) ? SETTLE_HEALTH[h as keyof typeof SETTLE_HEALTH] : "unknown health");
/** Running but unhealthy / still starting is not a green badge. */
const toneOf = (s: Probe["services"][number]): Tone => { const t = stateOf(s.state).tone; return t === "success" && s.health === "unhealthy" ? "danger" : t === "success" && s.health === "starting" ? "warning" : t; };

/**
 * #149: "Containers after start". Service names are UNTRUSTED agent text (already limited to ≤ 128 characters of `[A-Za-z0-9_.-]` by the result schema): rendered as React text only,
 * long names wrap. States and health are looked up in closed word lists. Never says "tested" or "verified data": a probe looks at containers, not at the restored data.
 */
export function SettleBlock({probe}: {probe: Probe}) {
    const lead = probe.status === "pending" ? SETTLE.pending : probe.status === "confirmed" ? SETTLE.confirmed(probe.settleSeconds) : probe.hasResult ? SETTLE.notConfirmed(probe.settleSeconds) : SETTLE.noResult;
    return (
        <section aria-labelledby="settle-h" data-testid="run-settle">
            <h2 id="settle-h" className="mb-2 text-lg font-semibold">{SETTLE.heading}</h2>
            <p className="text-sm" data-testid="run-settle-lead">{lead}</p>
            {probe.hasResult && probe.services.length === 0 && <p className="text-muted-foreground mt-2 text-sm">{SETTLE.emptyList}</p>}
            {probe.services.length > 0 && (
                <ul className="mt-2 space-y-1">
                    {probe.services.slice(0, MAX_NAMES_SHOWN).map((s) => {
                        const st = stateOf(s.state);
                        const notes = [healthOf(s.health), ...(s.restartCount > 0 ? [SETTLE.restarts(s.restartCount)] : []), ...(s.state === "exited" && s.exitCode !== null ? [SETTLE.exitCode(s.exitCode)] : [])];
                        return (
                            <li key={`${s.service}-${s.replica}`} className="flex flex-wrap items-center gap-2 text-sm">
                                <span className="font-medium break-all">{s.service}</span>
                                {s.replica > 1 && <span className="text-muted-foreground">({SETTLE.replica(s.replica)})</span>}
                                <ToneBadge tone={toneOf(s)}>{st.label}</ToneBadge>
                                <span className="text-muted-foreground">{notes.join(", ")}</span>
                            </li>
                        );
                    })}
                </ul>
            )}
            {(probe.missing.length > 0 || probe.ignored > 0 || probe.truncated) && (
                <ul className="mt-2 list-disc space-y-1 pl-5 text-sm break-words" data-testid="run-settle-notes">
                    {probe.missing.length > 0 && <li>{SETTLE.missing(probe.missing.slice(0, MAX_NAMES_SHOWN).join(", "))}</li>}
                    {probe.ignored > 0 && <li>{SETTLE.ignored(probe.ignored)}</li>}
                    {probe.truncated && <li>{SETTLE.truncated}</li>}
                </ul>
            )}
        </section>
    );
}
