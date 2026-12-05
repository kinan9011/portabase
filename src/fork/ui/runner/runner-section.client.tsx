"use client";

import {useRouter} from "next/navigation";
import * as React from "react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Label} from "@/components/ui/label";
import {designateRunnerAction, requestRunnerProbeAction, setRunnerTargetsAction, undesignateRunnerAction} from "@/fork/actions/runner.action";
import {ADMIN_TARGET_CLASSES, MAX_ADMIN_TARGETS} from "@/fork/runner/vocab";
import type {RunnerRow, RunnerTargetDto, RunnerView} from "@/fork/runner/view-model";
import {DangerousActionConfirm} from "@/fork/ui/dangerous-action-confirm";
import {ReasonButton} from "@/fork/ui/disabled-reason";
import {PRIMARY_AA} from "@/fork/ui/recovery/style";
import {RUNNER, RUNNER_ERRORS, stateText} from "@/fork/ui/runner/labels";
import {checkTargets, EMPTY_DRAFT, type TargetDraft, type TargetError, type TargetKind} from "@/fork/ui/runner/targets-form";
import {SecretInput, type SecretHandle} from "@/fork/ui/secret-input";
import {ToneBadge} from "@/fork/ui/tone-badge";

/**
 * Mirror-runner panel on the agent-channel page (#202, ADR-008). Every control calls a real server action; the services re-check system admin, the fork lock, the rate limit, the
 * password step-up (designate), eligibility and audit. This component only shows state and refusals in plain words. Secret handling: the account password lives only in an uncontrolled
 * `SecretInput`, is read once with `take()` and never enters state. The view model has no key, payload or token (strict DTO, `runner/view-model.ts`).
 */
type Reply = {ok: boolean; code?: string; count?: number};
type Busy = null | "designate" | "remove" | "check" | "targets";
const SELECT = "border-input bg-background h-9 w-full min-w-0 rounded-md border px-3 text-sm";
const POLL_MS = 10_000;

export function RunnerSection({view, lockedReason, transportReason, canDesignate}: {view: RunnerView; lockedReason: string | null; transportReason: string | null; canDesignate: boolean}) {
    const headingId = React.useId();
    return (
        <section aria-labelledby={headingId} className="flex flex-col gap-4" data-testid="runner-section">
            <div className="flex flex-col gap-1">
                <h2 id={headingId} className="text-lg font-semibold">{RUNNER.title}</h2>
                <p className="text-sm">{RUNNER.intro}</p>
            </div>
            {view.agents.length === 0 && <p className="text-sm">{RUNNER.empty}</p>}
            <ul className="flex flex-col gap-4">
                {view.agents.map((r) => <li key={r.agentId}><RunnerCard row={r} lockedReason={lockedReason} transportReason={transportReason} canDesignate={canDesignate}/></li>)}
            </ul>
        </section>
    );
}

function RunnerCard({row: r, lockedReason, transportReason, canDesignate}: {row: RunnerRow; lockedReason: string | null; transportReason: string | null; canDesignate: boolean}) {
    const router = useRouter();
    const pw = React.useRef<SecretHandle>(null);
    const msgRef = React.useRef<HTMLDivElement>(null);
    const confirmedRef = React.useRef(false);
    const [busy, setBusy] = React.useState<Busy>(null);
    const [ok, setOk] = React.useState("");
    const [err, setErr] = React.useState("");
    const [confirmRemove, setConfirmRemove] = React.useState(false);
    const [editing, setEditing] = React.useState(false);
    const st = stateText(r.state);
    const headingId = `runner-${r.agentId}`;

    // a running check finishes on the agent: poll server state while it is pending (no SSE)
    React.useEffect(() => {
        if (r.state.kind !== "checking") return;
        const t = setInterval(() => router.refresh(), POLL_MS);
        return () => clearInterval(t);
    }, [r.state.kind, router]);

    /** Runs one server action. Refusals show their plain-words text; success is claimed only on `ok: true`. Returns whether it succeeded. */
    async function run(kind: Exclude<Busy, null>, call: () => Promise<{data?: unknown} | undefined>, okText: (d: Reply) => string): Promise<boolean> {
        if (busy) return false;
        setBusy(kind); setOk(""); setErr("");
        let d: Reply | undefined;
        try { d = (await call())?.data as Reply | undefined; } catch { d = undefined; }
        setBusy(null);
        if (d && d.ok === true) { setOk(okText(d)); router.refresh(); msgRef.current?.focus(); return true; }
        setErr(d ? (RUNNER_ERRORS[d.code as keyof typeof RUNNER_ERRORS] ?? RUNNER.refused) : RUNNER.unreachable);
        return false;
    }

    const designate = () => {
        const password = pw.current?.take();
        if (!password) { setOk(""); setErr(RUNNER_ERRORS.step_up_failed); return; }
        void run("designate", () => designateRunnerAction({agentId: r.agentId, password}), () => RUNNER.ok.designated);
    };
    const remove = () => void run("remove", () => undesignateRunnerAction({agentId: r.agentId}), () => RUNNER.ok.removed);
    const check = () => void run("check", () => requestRunnerProbeAction({agentId: r.agentId}), () => RUNNER.ok.checkRequested);
    async function saveTargets(targets: unknown[]): Promise<boolean> {
        const done = await run("targets", () => setRunnerTargetsAction({agentId: r.agentId, targets}), (d) => RUNNER.ok.targetsSaved(d.count ?? targets.length));
        if (done) setEditing(false);
        return done;
    }

    const adminReason = lockedReason ?? (canDesignate ? null : RUNNER.reasons.notAdmin);
    const designateReason = adminReason ?? (r.enrolled ? null : RUNNER.reasons.notEnrolled);
    const checkReason = lockedReason ?? transportReason ?? (busy === "check" || r.state.kind === "checking" ? RUNNER.reasons.checkRunning
        : r.state.kind === "awaiting_role" ? RUNNER.reasons.needsRole : r.state.kind === "ineligible" ? RUNNER.reasons.cannotUse : null);

    return (
        <section aria-labelledby={headingId} aria-busy={busy !== null || undefined} className="flex flex-col gap-3 rounded-xl border p-4" data-testid="runner-card" data-agent-id={r.agentId}>
            <div className="flex flex-wrap items-center gap-2">
                <h3 id={headingId} className="font-semibold">{r.name}</h3>
                <ToneBadge tone={st.tone} busy={st.busy}>{st.label}</ToneBadge>
            </div>
            <p className="text-sm" data-testid="runner-state-detail">{st.detail}</p>

            {r.designated && (
                <div className="flex flex-col gap-1 text-sm">
                    <p><span className="text-muted-foreground">{RUNNER.fields.targets}: </span>{r.adminTargetCount === 0 ? RUNNER.fields.noTargets : r.adminTargetCount}</p>
                    {r.adminTargetCount === 0 && <p className="text-xs text-muted-foreground">{RUNNER.reasons.noTargets}</p>}
                    {r.targets.length > 0 && (
                        <ul className="flex flex-col gap-0.5 text-xs" data-testid="runner-targets">
                            {keyed(r.targets, (t) => `${t.label}|${t.kind}|${t.host}|${t.port ?? ""}`).map(([k, t]) => <li key={k}>{t.label} · {RUNNER.classes[t.class]} · {t.kind === "dns_name" ? t.host : `${t.host}:${t.port}`}</li>)}
                        </ul>
                    )}
                </div>
            )}

            <div ref={msgRef} tabIndex={-1} className="flex flex-col gap-1 outline-none focus-visible:outline-2 focus-visible:outline-foreground" data-testid="runner-messages">
                <div role="status" aria-live="polite" className="min-h-5 text-sm" data-testid="runner-ok">{ok}</div>
                <div role="alert" className="min-h-5 text-sm text-destructive" data-testid="runner-error">{err}</div>
            </div>

            {!r.designated && (
                <div className="flex flex-col gap-3">
                    <SecretInput ref={pw} label={RUNNER.password} name={`runner-pw-${r.agentId}`} purpose="current-password" describedBy={`${headingId}-pwhelp`}/>
                    <p id={`${headingId}-pwhelp`} className="text-xs text-muted-foreground">{RUNNER.passwordHelp}</p>
                    <ReasonButton className={`${PRIMARY_AA} w-fit`} reason={designateReason} onClick={designate}>{busy === "designate" ? RUNNER.actions.working : RUNNER.actions.designate}</ReasonButton>
                </div>
            )}

            {r.designated && (
                <div className="flex flex-wrap items-start gap-3">
                    <ReasonButton className={PRIMARY_AA} reason={checkReason} onClick={check}>{busy === "check" ? RUNNER.actions.checking : RUNNER.actions.check}</ReasonButton>
                    <ReasonButton id={`${headingId}-edit`} variant="outline" reason={adminReason} onClick={() => { setErr(""); setOk(""); setEditing(true); }}>{RUNNER.actions.editTargets}</ReasonButton>
                    <ReasonButton variant="destructive" reason={adminReason} onClick={() => { confirmedRef.current = false; setConfirmRemove(true); }}>{busy === "remove" ? RUNNER.actions.working : RUNNER.actions.remove}</ReasonButton>
                </div>
            )}

            {editing && r.designated && (
                <TargetsEditor
                    initial={r.targets} busy={busy === "targets"} agentName={r.name}
                    onInvalid={(n) => { setOk(""); setErr(RUNNER.targets.summary(n)); }}
                    onSave={saveTargets}
                    onCancel={() => { setEditing(false); setErr(""); setTimeout(() => document.getElementById(`${headingId}-edit`)?.focus(), 0); }}
                />
            )}

            {/* always mounted: Radix returns focus to the opener only when the dialog closes in place */}
            <DangerousActionConfirm
                open={confirmRemove}
                onOpenChange={setConfirmRemove}
                returnFocus={() => (confirmedRef.current ? msgRef.current : null)}
                title={RUNNER.confirm.remove.title}
                description={<p>{RUNNER.confirm.remove.body}</p>}
                confirmLabel={RUNNER.confirm.remove.button}
                onConfirm={() => { confirmedRef.current = true; setConfirmRemove(false); remove(); }}
            />
        </section>
    );
}

/** Stable React keys for a list without ids: the content plus its occurrence number (identical entries are allowed by the backend). */
function keyed<T>(items: readonly T[], content: (t: T) => string): [string, T][] {
    const seen = new Map<string, number>();
    return items.map((t) => { const c = content(t); const n = (seen.get(c) ?? 0) + 1; seen.set(c, n); return [`${c}#${n}`, t]; });
}

const toDraft = (t: RunnerTargetDto): TargetDraft => ({kind: t.kind, host: t.host, port: t.port !== undefined ? String(t.port) : "", class: t.class, label: t.label});

function TargetsEditor({initial, busy, agentName, onInvalid, onSave, onCancel}: {
    initial: RunnerTargetDto[]; busy: boolean; agentName: string; onInvalid: (errors: number) => void; onSave: (targets: unknown[]) => Promise<boolean>; onCancel: () => void;
}) {
    const uid = React.useId();
    const root = React.useRef<HTMLFormElement>(null);
    const nextId = React.useRef(0);
    const [items, setItems] = React.useState<{id: number; d: TargetDraft}[]>(() => initial.map((t) => ({id: nextId.current++, d: toDraft(t)})));
    const rows = items.map((x) => x.d);
    const [errors, setErrors] = React.useState<TargetError[]>([]);
    const [focusNew, setFocusNew] = React.useState(false);
    const patch = (id: number, p: Partial<TargetDraft>) => setItems((xs) => xs.map((x) => (x.id === id ? {...x, d: {...x.d, ...p}} : x)));
    const errOf = (i: number, f: TargetError["field"]) => errors.find((e) => e.index === i && e.field === f)?.message;
    const idOf = (i: number, f: string) => `${uid}-${i}-${f}`;

    React.useEffect(() => { root.current?.querySelector<HTMLElement>("input,select,button")?.focus(); }, []);
    React.useEffect(() => {
        if (!focusNew) return;
        setFocusNew(false);
        root.current?.querySelector<HTMLElement>(`[data-row="${rows.length - 1}"] select`)?.focus();
    }, [focusNew, rows.length]);

    function submit(e: React.FormEvent) {
        e.preventDefault();
        if (busy) return;
        const res = checkTargets(rows);
        if (!res.ok) {
            setErrors(res.errors);
            onInvalid(res.errors.length);
            const first = res.errors.find((x) => x.field !== "list");
            setTimeout(() => (first ? root.current?.querySelector<HTMLElement>(`[id="${idOf(first.index, first.field)}"]`) : root.current?.querySelector<HTMLElement>("button"))?.focus(), 0);
            return;
        }
        setErrors([]);
        void onSave(res.targets);
    }

    return (
        <form ref={root} method="post" onSubmit={submit} noValidate aria-label={`${RUNNER.targets.title}: ${agentName}`} className="flex flex-col gap-3 rounded-lg border p-3" data-testid="targets-editor">
            <h4 className="text-sm font-medium">{RUNNER.targets.title}</h4>
            <p className="text-xs text-muted-foreground">{RUNNER.targets.help}</p>
            {items.map(({id, d: row}, i) => (
                <fieldset key={id} data-row={i} className="grid grid-cols-1 gap-3 rounded-md border p-3 sm:grid-cols-2">
                    <legend className="px-1 text-sm font-medium">{RUNNER.targets.row(i + 1)}</legend>
                    <Field id={idOf(i, "kind")} label={RUNNER.targets.kind}>
                        <select id={idOf(i, "kind")} className={SELECT} value={row.kind} onChange={(e) => patch(id, {kind: e.target.value as TargetKind})}>
                            {(["tcp", "dns_tcp", "dns_name"] as const).map((k) => <option key={k} value={k}>{RUNNER.targets.kinds[k]}</option>)}
                        </select>
                    </Field>
                    <Field id={idOf(i, "host")} label={RUNNER.targets.host} error={errOf(i, "host")}>
                        <Input id={idOf(i, "host")} value={row.host} maxLength={253} spellCheck={false} autoComplete="off" onChange={(e) => patch(id, {host: e.target.value})} aria-invalid={errOf(i, "host") ? true : undefined} aria-describedby={errOf(i, "host") ? `${idOf(i, "host")}-err` : undefined}/>
                    </Field>
                    {row.kind !== "dns_name" && (
                        <Field id={idOf(i, "port")} label={RUNNER.targets.port} error={errOf(i, "port")}>
                            <Input id={idOf(i, "port")} value={row.port} inputMode="numeric" maxLength={5} autoComplete="off" onChange={(e) => patch(id, {port: e.target.value})} aria-invalid={errOf(i, "port") ? true : undefined} aria-describedby={errOf(i, "port") ? `${idOf(i, "port")}-err` : undefined}/>
                        </Field>
                    )}
                    <Field id={idOf(i, "class")} label={RUNNER.targets.class} error={errOf(i, "class")}>
                        <select id={idOf(i, "class")} className={SELECT} value={row.class} onChange={(e) => patch(id, {class: e.target.value as TargetDraft["class"]})} aria-invalid={errOf(i, "class") ? true : undefined} aria-describedby={errOf(i, "class") ? `${idOf(i, "class")}-err` : undefined}>
                            {ADMIN_TARGET_CLASSES.map((c) => <option key={c} value={c}>{RUNNER.classes[c]}</option>)}
                        </select>
                    </Field>
                    <Field id={idOf(i, "label")} label={RUNNER.targets.label} error={errOf(i, "label")}>
                        <Input id={idOf(i, "label")} value={row.label} maxLength={64} autoComplete="off" onChange={(e) => patch(id, {label: e.target.value})} aria-invalid={errOf(i, "label") ? true : undefined} aria-describedby={errOf(i, "label") ? `${idOf(i, "label")}-err` : undefined}/>
                    </Field>
                    <div className="flex items-end">
                        <Button type="button" variant="outline" size="sm" aria-label={RUNNER.targets.removeRow(i + 1)} onClick={() => { setItems((xs) => xs.filter((x) => x.id !== id)); setErrors([]); }}>{RUNNER.targets.removeRowText}</Button>
                    </div>
                </fieldset>
            ))}
            {errors.some((e) => e.field === "list") && <p className="text-xs text-destructive">{errors.find((e) => e.field === "list")?.message}</p>}
            <div className="flex flex-wrap items-start gap-3">
                <ReasonButton type="button" variant="outline" reason={rows.length >= MAX_ADMIN_TARGETS ? RUNNER.targets.limit : null} onClick={() => { setItems((xs) => [...xs, {id: nextId.current++, d: {...EMPTY_DRAFT}}]); setFocusNew(true); }}>{RUNNER.targets.add}</ReasonButton>
                <ReasonButton type="submit" className={PRIMARY_AA} reason={null} aria-disabled={busy || undefined}>{busy ? RUNNER.actions.working : RUNNER.targets.save}</ReasonButton>
                <Button type="button" variant="outline" onClick={onCancel}>{RUNNER.targets.cancel}</Button>
            </div>
        </form>
    );
}

function Field({id, label, error, children}: {id: string; label: string; error?: string; children: React.ReactNode}) {
    return (
        <div className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor={id}>{label}</Label>
            {children}
            {error && <p id={`${id}-err`} className="text-xs text-destructive">{error}</p>}
        </div>
    );
}
