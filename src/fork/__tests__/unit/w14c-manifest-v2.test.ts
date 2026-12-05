import {execFileSync} from "node:child_process";
import {createSign} from "node:crypto";
import {mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {describe, expect, it} from "vitest";
import {canonicalJson} from "@/fork/canonical";
import {buildManifest} from "@/fork/manifest/build";
import {ManifestAny, ManifestV1, ManifestV2} from "@/fork/manifest/schema";
import {signManifest} from "@/fork/manifest/sign";
import {verifyManifestBundle} from "@/fork/manifest/verify";
import {artifactFacts, rpFacts, signedFixture, testKeypair} from "@/fork/__tests__/w14-fixtures";
import {signedFixtureV2, signManifestV2Test, signRaw, v2FromV1} from "@/fork/__tests__/w14c-v2-fixtures";

const hasOpenssl = (() => { try { execFileSync("openssl", ["version"], {stdio: "ignore"}); return true; } catch { return false; } })();
const ROOT = process.cwd();

// plain JSON copies the matrix can mutate
const v1Doc = () => JSON.parse(JSON.stringify(signedFixture().manifest)) as Record<string, any>;
const v2Doc = () => JSON.parse(JSON.stringify(signedFixtureV2().manifest)) as Record<string, any>;
const ok = (d: unknown) => ManifestAny.safeParse(d).success;

describe("#139 manifest v2 schema (reader): accept/reject matrix", () => {
    it("accepts v1 and v2, each through its own strict schema", () => {
        expect(ok(v1Doc())).toBe(true);
        expect(ManifestV1.safeParse(v1Doc()).success).toBe(true);
        expect(ok(v2Doc())).toBe(true);
        expect(ManifestV2.safeParse(v2Doc()).success).toBe(true);
        expect(ManifestV1.safeParse(v2Doc()).success).toBe(false);
        expect(ManifestV2.safeParse(v1Doc()).success).toBe(false);
    });

    it("accepts v2 with all three new fields null, and at the length limits", () => {
        const d = v2Doc(); d.compose_sha256 = null; d.artifacts[0].resource_key = null; d.artifacts[0].original_path = null;
        expect(ok(d)).toBe(true);
        const e = v2Doc(); e.artifacts[0].resource_key = "k".repeat(256); e.artifacts[0].original_path = "p".repeat(1024);
        expect(ok(e)).toBe(true);
        const f = v2Doc(); f.artifacts[0].original_path = ""; // empty path is allowed (only max is bounded)
        expect(ok(f)).toBe(true);
    });

    it("v2: every new field is REQUIRED (missing ⇒ rejected)", () => {
        const a = v2Doc(); delete a.compose_sha256; expect(ok(a)).toBe(false);
        const b = v2Doc(); delete b.artifacts[0].resource_key; expect(ok(b)).toBe(false);
        const c = v2Doc(); delete c.artifacts[0].original_path; expect(ok(c)).toBe(false);
        // missing on ONE artifact of several is enough
        const f = signedFixtureV2({artifacts: [artifactFacts(), artifactFacts({sourceName: "db-two"})]});
        const d = JSON.parse(JSON.stringify(f.manifest)); delete d.artifacts[1].resource_key; expect(ok(d)).toBe(false);
    });

    it("v2: wrong types are rejected", () => {
        for (const bad of [1, true, {}, [], undefined]) {
            const a = v2Doc(); a.compose_sha256 = bad; expect(ok(a), `compose ${String(bad)}`).toBe(false);
            const b = v2Doc(); b.artifacts[0].resource_key = bad; expect(ok(b), `rk ${String(bad)}`).toBe(false);
            const c = v2Doc(); c.artifacts[0].original_path = bad; expect(ok(c), `op ${String(bad)}`).toBe(false);
        }
    });

    it("v2: over-length / empty resource_key and over-length original_path are rejected", () => {
        const a = v2Doc(); a.artifacts[0].resource_key = "k".repeat(257); expect(ok(a)).toBe(false);
        const b = v2Doc(); b.artifacts[0].resource_key = ""; expect(ok(b)).toBe(false);
        const c = v2Doc(); c.artifacts[0].original_path = "p".repeat(1025); expect(ok(c)).toBe(false);
    });

    it("v2: compose_sha256 must be 64 lowercase hex", () => {
        for (const bad of ["A".repeat(64), "a".repeat(63), "a".repeat(65), "g".repeat(64), "", "sha256:" + "a".repeat(64), " " + "a".repeat(63)]) {
            const d = v2Doc(); d.compose_sha256 = bad; expect(ok(d), bad).toBe(false);
        }
    });

    it("both versions are strict: an unknown key at top level, in rp or in an artifact is rejected", () => {
        for (const mk of [v1Doc, v2Doc]) {
            const a = mk(); a.evil = 1; expect(ok(a)).toBe(false);
            const b = mk(); b.rp.evil = 1; expect(ok(b)).toBe(false);
            const c = mk(); c.artifacts[0].evil = 1; expect(ok(c)).toBe(false);
            const d = mk(); d.inventory = {evil: 1}; expect(ok(d)).toBe(false);
        }
    });

    it("v1 carrying ANY v2-only key is rejected", () => {
        const a = v1Doc(); a.compose_sha256 = null; expect(ok(a)).toBe(false);
        const b = v1Doc(); b.artifacts[0].resource_key = null; expect(ok(b)).toBe(false);
        const c = v1Doc(); c.artifacts[0].original_path = null; expect(ok(c)).toBe(false);
    });

    it("only versions 1 and 2 exist: 0, 3, '2', 2.0-as-string, null, missing are rejected", () => {
        for (const bad of [0, 3, -1, "2", "1", null, undefined, 2.5, true]) {
            const d = v2Doc(); d.manifest_version = bad; expect(ok(d), String(bad)).toBe(false);
            const e = v1Doc(); e.manifest_version = bad; expect(ok(e), String(bad)).toBe(false);
        }
    });

    it("v2 keeps every v1 field and constraint (rp / artifact / inventory rules apply unchanged)", () => {
        const a = v2Doc(); a.rp.consistency_level = "frozen"; expect(ok(a)).toBe(false);
        const b = v2Doc(); b.kid = "XYZ"; expect(ok(b)).toBe(false);
        const c = v2Doc(); c.artifacts[0].plaintext_sha256 = "nothex"; expect(ok(c)).toBe(false);
        const d = v2Doc(); d.rp.sequence = 0; expect(ok(d)).toBe(false);
    });
});

describe("#139 manifest v2: verifyManifestBundle end to end (really signed bundles)", () => {
    it("a signed v2 bundle verifies, reports version 2 and carries the new fields; canonical bytes round-trip", () => {
        const f = signedFixtureV2();
        const r = verifyManifestBundle({json: f.signed.json, sig: f.signed.sig}, f.anchors, {stackId: f.rp.stackId, rpId: f.rp.id, sequence: 3});
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.version).toBe(2);
        expect(r.kid).toBe(f.key.kid);
        expect(r.manifest.manifest_version).toBe(2);
        if (r.manifest.manifest_version === 2) {
            expect(r.manifest.compose_sha256).toMatch(/^[0-9a-f]{64}$/);
            expect(r.manifest.artifacts[0].resource_key).toBe("volume:appdata");
            expect(r.manifest.artifacts[0].original_path).toBe("/srv/app/data");
        }
        expect(canonicalJson(JSON.parse(f.signed.json))).toBe(f.signed.json);
    });

    it("a signed v1 bundle still verifies and reports version 1 (regression)", () => {
        const f = signedFixture();
        const r = verifyManifestBundle({json: f.signed.json, sig: f.signed.sig}, f.anchors, {stackId: f.rp.stackId, rpId: f.rp.id, sequence: 3});
        expect(r.ok).toBe(true);
        if (r.ok) { expect(r.version).toBe(1); expect(r.manifest.manifest_version).toBe(1); expect(r.manifest).not.toHaveProperty("compose_sha256"); }
    });

    it("all-null v2 verifies", () => {
        const f = signedFixtureV2({v2: {composeSha256: null, resourceKey: null, originalPath: null}});
        expect(verifyManifestBundle({json: f.signed.json, sig: f.signed.sig}, f.anchors, {stackId: f.rp.stackId}).ok).toBe(true);
    });

    it("FORGED v2: a changed byte, a flipped signature bit, a foreign key and a wrong kid are rejected with the v1 codes", () => {
        const f = signedFixtureV2();
        const e = {stackId: f.rp.stackId};
        const tampered = f.signed.json.replace('"original_path":"/srv/app/data"', '"original_path":"/srv/app/datb"');
        expect(tampered).not.toBe(f.signed.json);
        expect(verifyManifestBundle({json: tampered, sig: f.signed.sig}, f.anchors, e)).toEqual({ok: false, code: "bad_signature"});
        const tamperedSha = f.signed.json.replace(f.manifest.compose_sha256!, "b".repeat(64));
        expect(verifyManifestBundle({json: tamperedSha, sig: f.signed.sig}, f.anchors, e)).toEqual({ok: false, code: "bad_signature"});
        const flipped = Buffer.from(f.signed.sig); flipped[10] ^= 1;
        expect(verifyManifestBundle({json: f.signed.json, sig: flipped}, f.anchors, e)).toEqual({ok: false, code: "bad_signature"});
        const evil = testKeypair();
        const forged = Buffer.from(createSign("sha256").update(f.signed.json).sign(evil.privateKey));
        expect(verifyManifestBundle({json: f.signed.json, sig: forged}, f.anchors, e)).toEqual({ok: false, code: "bad_signature"});
        // wrong kid: signed by another key that is not a trust anchor
        const g = signedFixtureV2({key: evil});
        expect(verifyManifestBundle({json: g.signed.json, sig: g.signed.sig}, f.anchors, {stackId: g.rp.stackId})).toEqual({ok: false, code: "unknown_kid"});
        // an anchor whose pem does not hash to its kid is ignored
        expect(verifyManifestBundle({json: g.signed.json, sig: g.signed.sig}, [{kid: g.key.kid, publicKeyPem: f.anchors[0].publicKeyPem}], {stackId: g.rp.stackId})).toEqual({ok: false, code: "unknown_kid"});
    });

    it("v2 is held to the canonical form: a pretty-printed or re-ordered document is not_canonical", () => {
        const f = signedFixtureV2();
        const e = {stackId: f.rp.stackId};
        expect(verifyManifestBundle({json: JSON.stringify(JSON.parse(f.signed.json), null, 2), sig: f.signed.sig}, f.anchors, e)).toEqual({ok: false, code: "not_canonical"});
        const d = JSON.parse(f.signed.json);
        const reordered = JSON.stringify({manifest_version: d.manifest_version, ...d});
        expect(reordered).not.toBe(f.signed.json);
        expect(verifyManifestBundle({json: reordered, sig: f.signed.sig}, f.anchors, e)).toEqual({ok: false, code: "not_canonical"});
    });

    it("binding and anti-rollback behave as for v1", () => {
        const f = signedFixtureV2({rp: {sequence: 4}});
        const b = {json: f.signed.json, sig: f.signed.sig};
        expect(verifyManifestBundle(b, f.anchors, {stackId: rpFacts().stackId})).toEqual({ok: false, code: "stack_mismatch"});
        expect(verifyManifestBundle(b, f.anchors, {stackId: f.rp.stackId, rpId: rpFacts().id})).toEqual({ok: false, code: "rp_mismatch"});
        expect(verifyManifestBundle(b, f.anchors, {stackId: f.rp.stackId, rpId: f.rp.id, sequence: 5})).toEqual({ok: false, code: "sequence_mismatch"});
        expect(verifyManifestBundle(b, f.anchors, {stackId: f.rp.stackId, minSequence: 5})).toEqual({ok: false, code: "rollback"});
        expect(verifyManifestBundle(b, f.anchors, {stackId: f.rp.stackId, minSequence: 4}).ok).toBe(true);
    });

    it("VALIDLY SIGNED but malformed documents are bad_schema (the rejection is the schema, not the signature)", () => {
        const f = signedFixtureV2();
        const e = {stackId: f.rp.stackId};
        const sign = (doc: unknown) => { const json = canonicalJson(doc); return {json, sig: signRaw(json, f.key.privateKey)}; };
        const cases: Record<string, (d: any) => void> = {
            "v2 missing compose_sha256": (d) => { delete d.compose_sha256; },
            "v2 missing resource_key": (d) => { delete d.artifacts[0].resource_key; },
            "v2 missing original_path": (d) => { delete d.artifacts[0].original_path; },
            "v2 bad hex": (d) => { d.compose_sha256 = "Z".repeat(64); },
            "v2 over-long resource_key": (d) => { d.artifacts[0].resource_key = "k".repeat(257); },
            "v2 over-long original_path": (d) => { d.artifacts[0].original_path = "p".repeat(1025); },
            "v2 extra key": (d) => { d.extra = 1; },
            "v3": (d) => { d.manifest_version = 3; },
            "v0": (d) => { d.manifest_version = 0; },
            "version as string": (d) => { d.manifest_version = "2"; },
            "v1 + compose_sha256": (d) => { d.manifest_version = 1; for (const a of d.artifacts) { delete a.resource_key; delete a.original_path; } },
            "v1 + resource_key": (d) => { d.manifest_version = 1; delete d.compose_sha256; for (const a of d.artifacts) delete a.original_path; },
            "v1 + original_path": (d) => { d.manifest_version = 1; delete d.compose_sha256; for (const a of d.artifacts) delete a.resource_key; },
        };
        for (const [name, mutate] of Object.entries(cases)) {
            const d = JSON.parse(f.signed.json); mutate(d);
            const b = sign(d);
            expect(verifyManifestBundle(b, f.anchors, e), name).toEqual({ok: false, code: "bad_schema"});
        }
        // control: the same signing path with an UNMODIFIED document is accepted
        expect(verifyManifestBundle(sign(JSON.parse(f.signed.json)), f.anchors, e).ok).toBe(true);
    });

    it("CANARY: a secret planted in a signed v2 extra key is rejected; no new field is secret-shaped", () => {
        const f = signedFixtureV2();
        const CANARY = "CANARY-SECRET-v2-7d1e";
        expect(f.signed.json).not.toContain(CANARY);
        const d = JSON.parse(f.signed.json); d.artifacts[0].password = CANARY; d.secret_note = CANARY;
        const json = canonicalJson(d);
        expect(verifyManifestBundle({json, sig: signRaw(json, f.key.privateKey)}, f.anchors, {stackId: f.rp.stackId})).toEqual({ok: false, code: "bad_schema"});
        for (const k of ["compose_sha256", "resource_key", "original_path"]) expect(k).not.toMatch(/password|secret|token|credential|private|apikey|access_?key/i);
    });

    it.skipIf(!hasOpenssl)("OFFLINE: plain `openssl dgst -sha256 -verify` accepts a signed v2 manifest and rejects a tampered one", () => {
        const f = signedFixtureV2();
        const dir = mkdtempSync(path.join(tmpdir(), "w14c-openssl-"));
        try {
            writeFileSync(path.join(dir, "manifest.json"), f.signed.json);
            writeFileSync(path.join(dir, "manifest.json.sig"), f.signed.sig);
            writeFileSync(path.join(dir, "pub.pem"), f.key.publicKey);
            const args = ["dgst", "-sha256", "-verify", path.join(dir, "pub.pem"), "-signature", path.join(dir, "manifest.json.sig"), path.join(dir, "manifest.json")];
            expect(execFileSync("openssl", args).toString()).toContain("Verified OK");
            writeFileSync(path.join(dir, "manifest.json"), f.signed.json.replace("/srv/app/data", "/srv/app/datb"));
            expect(() => execFileSync("openssl", args, {stdio: "pipe"})).toThrow();
        } finally { rmSync(dir, {recursive: true, force: true}); }
    });
});

describe("#139 the WRITER still emits manifest v1 (static guard)", () => {
    const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    const src = (rel: string) => strip(readFileSync(path.join(ROOT, rel), "utf8"));

    it("buildManifest output is a v1 document: valid v1, not valid v2, no v2 keys", () => {
        const m = buildManifest(rpFacts(), [artifactFacts()], null, {kid: "0123456789ab", signedAt: new Date(), verifiedAt: new Date()});
        expect(m.manifest_version).toBe(1);
        expect(ManifestV1.safeParse(m).success).toBe(true);
        expect(ManifestV2.safeParse(m).success).toBe(false);
        expect(m).not.toHaveProperty("compose_sha256");
        expect(m.artifacts[0]).not.toHaveProperty("resource_key");
        expect(m.artifacts[0]).not.toHaveProperty("original_path");
    });

    it("signManifest (the production signer) throws on a v2 document and signs v1 only", () => {
        const key = testKeypair();
        const f = signedFixture({key});
        expect(() => signManifest(v2FromV1(f.manifest) as never, key.privateKey)).toThrow();
        expect(JSON.parse(signManifest(f.manifest, key.privateKey).json).manifest_version).toBe(1);
        // a v2 test signature is only possible through the test-only helper
        expect(signManifestV2Test(v2FromV1(f.manifest), key.privateKey).json).toContain('"manifest_version":2');
    });

    it("writer sources never mention v2: build.ts, verify/service.ts, sign.ts, store.ts", () => {
        for (const f of ["src/fork/manifest/build.ts", "src/fork/verify/service.ts", "src/fork/manifest/sign.ts", "src/fork/manifest/store.ts"]) {
            expect(src(f), f).not.toMatch(/ManifestV2|ManifestArtifactV2|ManifestAny|compose_sha256|resource_key|original_path|signManifestV2/);
        }
        expect(src("src/fork/manifest/build.ts")).toMatch(/MANIFEST_VERSION/);
        expect(src("src/fork/manifest/schema.ts")).toMatch(/MANIFEST_VERSION\s*=\s*1\s+as\s+const/);
    });

    it("no production file under src/ imports the test-only v2 signer or fixtures", () => {
        const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = path.join(d, n); return statSync(p).isDirectory() ? (n === "node_modules" ? [] : walk(p)) : /\.(ts|tsx)$/.test(n) ? [p] : []; });
        const prod = walk(path.join(ROOT, "src")).filter((p) => !/[\\/]__tests__[\\/]/.test(p));
        expect(prod.length).toBeGreaterThan(100);
        for (const p of prod) expect(readFileSync(p, "utf8"), p).not.toMatch(/w14c-v2-fixtures|signManifestV2/);
    });
});
