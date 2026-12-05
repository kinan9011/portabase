import {ADMIN_TARGET_CLASSES, MAX_ADMIN_TARGETS} from "@/fork/runner/vocab";

/**
 * Client-side check of the isolation-check targets. Pure, no `node:net`, so the browser bundle stays clean. It mirrors the SHAPE rules of `parseAdminTargets` (kind, port, label, class,
 * count, hostname or IP literal form) and gives a message per field. It does NOT decide routability (loopback, link-local, multicast): the server is the authority and its refusal is shown.
 * Whatever the client refuses, the server refuses too (pinned by a parity test), so a client slip can only be too lenient, never too strict.
 */
export type TargetKind = "tcp" | "dns_tcp" | "dns_name";
export type TargetDraft = {kind: TargetKind; host: string; port: string; class: (typeof ADMIN_TARGET_CLASSES)[number]; label: string};
export const EMPTY_DRAFT: TargetDraft = {kind: "tcp", host: "", port: "", class: "database", label: ""};
export type TargetField = "host" | "port" | "class" | "label" | "list";
export type TargetError = {index: number; field: TargetField; message: string};
export type TargetPayload = {kind: TargetKind; host: string; port?: number; class: TargetDraft["class"]; label: string};

// Twins of `LABEL_RE` (runner/targets.ts) and `HOSTNAME_RE` / `isProbeHostname` (runner/payload-schema.ts, imports `node:net`); a parity test pins them.
const LABEL_RE = /^[A-Za-z0-9 ._-]{1,64}$/;
const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const isHostname = (h: string) => HOSTNAME_RE.test(h) && !/\.[0-9]+$/.test(h);
const V4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const looksV6 = (h: string) => h.includes(":") && /^[0-9a-fA-F:.]+$/.test(h) && h.length <= 45;
const isIp = (h: string) => V4.test(h) || looksV6(h);

export const TARGET_MESSAGES = {
    host: "Enter an IP address or a lowercase host name, without http://, a path or a user name.",
    hostIpOnly: "This check type needs the IP address of the resolver.",
    hostNameOnly: "This check type needs a lowercase host name, not an IP address.",
    port: "Enter a port from 1 to 65535.",
    class: "Choose what this address is.",
    label: "Use 1 to 64 letters, digits, spaces, dots, dashes or underscores.",
    tooMany: `At most ${MAX_ADMIN_TARGETS} addresses can be checked.`,
} as const;

export function checkTargets(drafts: readonly TargetDraft[]): {ok: true; targets: TargetPayload[]} | {ok: false; errors: TargetError[]} {
    const errors: TargetError[] = [];
    const targets: TargetPayload[] = [];
    if (drafts.length > MAX_ADMIN_TARGETS) errors.push({index: MAX_ADMIN_TARGETS, field: "list", message: TARGET_MESSAGES.tooMany});
    drafts.forEach((d, index) => {
        const host = d.host.trim();
        const label = d.label.trim();
        const e = (field: TargetField, message: string) => errors.push({index, field, message});
        if (!(ADMIN_TARGET_CLASSES as readonly string[]).includes(d.class)) e("class", TARGET_MESSAGES.class);
        if (!LABEL_RE.test(label)) e("label", TARGET_MESSAGES.label);
        let port: number | undefined;
        if (d.kind === "dns_name") {
            if (!isHostname(host)) e("host", isIp(host) ? TARGET_MESSAGES.hostNameOnly : TARGET_MESSAGES.host);
        } else {
            if (!/^\d{1,5}$/.test(d.port.trim()) || Number(d.port) < 1 || Number(d.port) > 65535) e("port", TARGET_MESSAGES.port); else port = Number(d.port.trim());
            if (d.kind === "dns_tcp") { if (!isIp(host)) e("host", TARGET_MESSAGES.hostIpOnly); } else if (!isIp(host) && !isHostname(host)) e("host", TARGET_MESSAGES.host);
        }
        targets.push({kind: d.kind, host, ...(d.kind !== "dns_name" && port !== undefined ? {port} : {}), class: d.class, label});
    });
    return errors.length ? {ok: false, errors} : {ok: true, targets};
}
