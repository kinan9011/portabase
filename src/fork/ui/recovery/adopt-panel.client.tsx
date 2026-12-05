"use client";

import Link from "next/link";
import * as React from "react";
import {adoptRestoredStackAction, previewAdoptionAction} from "@/fork/actions/restore-run.action";
import type {AdoptPreview} from "@/fork/restore-run/adopt";
import type {RestoreRunView} from "@/fork/restore-run/view";
import {DangerousActionConfirm} from "@/fork/ui/dangerous-action-confirm";
import {ReasonButton} from "@/fork/ui/disabled-reason";
import {verdict} from "@/fork/ui/recovery/call";
import {ADOPT, adoptReasonText} from "@/fork/ui/recovery/labels";
import {PRIMARY_AA} from "@/fork/ui/recovery/style";
import {SecretInput, type SecretHandle} from "@/fork/ui/secret-input";
import {useAnnounce} from "@/fork/ui/status-announcer";

type Done = {targetStackId: string; nextRun: string | null; deferred: number};
const codeOf = (data: Record<string, unknown> | null, code: string) => (data && typeof data.reason === "string" ? data.reason : code);
const utc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/**
 * #148 "Protect this stack again" (run page, next steps). Preview first (read-only), then a confirm dialog, then the real action; the result is what the
 * server said, as one fixed sentence per closed code. Names (stack, machine, sources, services) come from the server bounded and render as text only.
 * DB passwords live in write-only DOM fields (`SecretInput`), read once at confirm and cleared.
 */
export function AdoptPanel({view, locked}: {view: RestoreRunView; locked: boolean}) {
    const announce = useAnnounce();
    const a = view.adoption;
    const machine = view.targetAgentName;
    const [preview, setPreview] = React.useState<AdoptPreview | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [open, setOpen] = React.useState(false);
    const [err, setErr] = React.useState<string | null>(null);
    const [done, setDone] = React.useState<Done | null>(null);
    const secrets = React.useRef<Record<string, SecretHandle | null>>({});
    if (!a) return null;

    const fail = (t: string) => { setErr(t); announce(t); };
    const load = async () => {
        if (busy) return;
        setBusy(true); setErr(null);
        try {
            const r = await previewAdoptionAction({runId: view.id});
            const v = verdict(r);
            if (v.ok) setPreview((v.data as {preview: AdoptPreview}).preview);
            else fail(adoptReasonText(codeOf((r?.data ?? null) as Record<string, unknown> | null, v.code)));
        } catch { fail(adoptReasonText("failed")); } finally { setBusy(false); }
    };
    const go = async () => {
        if (busy || !preview) return;
        setBusy(true); setErr(null);
        const pw: Record<string, string> = {};
        for (const svc of preview.needsPassword) { const v = secrets.current[svc]?.take(); if (v) pw[svc] = v; }
        try {
            const r = await adoptRestoredStackAction({runId: view.id, secrets: pw});
            const v = verdict(r);
            if (v.ok) {
                const d = v.data as unknown as Done;
                setDone({targetStackId: d.targetStackId, nextRun: d.nextRun, deferred: d.deferred});
                announce(ADOPT.done(machine));
            } else fail(adoptReasonText(codeOf((r?.data ?? null) as Record<string, unknown> | null, v.code)));
        } catch { fail(adoptReasonText("failed")); } finally {
            for (const s of Object.values(secrets.current)) s?.clear();
            setBusy(false);
        }
    };

    const stackLink = (id: string) => <p className="text-sm"><Link href={`/dashboard/stacks/${id}`} className="underline underline-offset-4">{ADOPT.openStack}</Link></p>;
    const manual = <p className="text-muted-foreground text-sm" data-testid="adopt-manual">{ADOPT.manual}</p>;
    const blocked = !a.allowed ? adoptReasonText("forbidden") : locked ? adoptReasonText("locked") : null;

    let body: React.ReactNode;
    if (done) {
        body = (
            <div data-testid="adopt-done" className="space-y-2 text-sm">
                <p>{ADOPT.done(machine)}</p>
                {done.nextRun && <p>{ADOPT.nextRun(utc(done.nextRun))}</p>}
                {done.deferred > 0 && <p>{ADOPT.deferred(done.deferred)}</p>}
                <p>{ADOPT.oldKept}</p>
                {stackLink(done.targetStackId)}
            </div>
        );
    } else if (a.state === "protected") {
        body = <div data-testid="adopt-protected" className="space-y-2 text-sm"><p>{ADOPT.protectedNow(machine)}</p>{a.targetStackId && stackLink(a.targetStackId)}</div>;
    } else if (a.state === "unavailable") {
        body = <div data-testid="adopt-unavailable" className="space-y-2 text-sm"><p>{adoptReasonText(a.reason ?? "failed")}</p>{manual}</div>;
    } else if (!preview) {
        body = (
            <div className="space-y-2">
                <p className="text-sm">{ADOPT.intro(machine)}</p>
                <ReasonButton variant="outline" reason={blocked ?? (busy ? ADOPT.loading : null)} onClick={() => { void load(); }} data-testid="adopt-review">{ADOPT.review}</ReasonButton>
                {manual}
            </div>
        );
    } else {
        const p = preview;
        const nc = p.notCarried;
        const extra = [nc.manual > 0 ? ADOPT.notCarriedManual(nc.manual) : null, nc.accepted > 0 ? ADOPT.notCarriedAccepted(nc.accepted) : null, nc.stop > 0 ? ADOPT.notCarriedStop(nc.stop) : null].filter((x): x is string => x !== null);
        const anyNotCarried = nc.keys.length > 0 || nc.databases.length > 0 || extra.length > 0;
        body = (
            <div data-testid="adopt-preview" className="space-y-3 text-sm">
                <p className="break-words">{ADOPT.intro(machine)}</p>
                <p className="font-medium break-words" data-testid="adopt-target">{p.targetStackName}</p>
                <p>{p.verification === "verified_by_probe" ? ADOPT.checkProbe(view.settleProbe?.settleSeconds ?? 30) : ADOPT.checkStarted}</p>
                <h4 className="font-semibold">{ADOPT.sourcesH}</h4>
                <ul className="list-disc space-y-1 pl-5 break-words" data-testid="adopt-sources">{p.sources.map((s) => <li key={`${s.role}:${s.name}`}>{s.name}</li>)}</ul>
                <ul className="space-y-1">
                    <li>{p.schedule ? ADOPT.schedule(p.schedule.preset, p.schedule.timezone) : ADOPT.noSchedule}</li>
                    {p.keepLast !== null && <li>{ADOPT.keepLast(p.keepLast)}</li>}
                    <li>{ADOPT.channels(p.channels)}</li>
                </ul>
                {anyNotCarried && (
                    <div data-testid="adopt-not-carried">
                        <h4 className="font-semibold">{ADOPT.notCarriedH}</h4>
                        <ul className="list-disc space-y-1 pl-5 break-words">
                            {nc.keys.length > 0 && <li>{ADOPT.notCarriedKeys(nc.keys)}</li>}
                            {nc.databases.length > 0 && <li>{ADOPT.notCarriedDb(nc.databases)}</li>}
                            {extra.map((x) => <li key={x}>{x}</li>)}
                        </ul>
                    </div>
                )}
                {p.needsPassword.length > 0 && (
                    <fieldset className="space-y-2" data-testid="adopt-passwords">
                        <legend className="font-semibold">{ADOPT.passwordH}</legend>
                        <p className="text-muted-foreground">{ADOPT.passwordHelp}</p>
                        {p.needsPassword.map((svc) => <SecretInput key={svc} name={`adopt-pw-${svc}`} label={ADOPT.password(svc)} required ref={(h) => { secrets.current[svc] = h; }}/>)}
                    </fieldset>
                )}
                <p data-testid="adopt-old-kept">{ADOPT.oldKept}</p>
                <ReasonButton className={PRIMARY_AA} reason={blocked ?? (busy ? ADOPT.busy : null)} onClick={() => setOpen(true)} data-testid="adopt-button">{ADOPT.button}</ReasonButton>
                {manual}
                <DangerousActionConfirm open={open} onOpenChange={setOpen} title={ADOPT.confirmTitle} confirmLabel={ADOPT.confirm} onConfirm={() => { void go(); }}
                    description={<><p className="break-words">{ADOPT.confirmBody(p.sources.length, machine)}</p><p>{ADOPT.oldKept}</p></>}/>
            </div>
        );
    }
    return (
        <section aria-labelledby="adopt-h" data-testid="adopt-panel" className="mt-4 space-y-2 rounded-lg border p-4">
            <h3 id="adopt-h" className="text-base font-semibold">{ADOPT.title}</h3>
            {body}
            {err && <p role="alert" data-testid="adopt-error" className="text-sm">{err}</p>}
        </section>
    );
}
