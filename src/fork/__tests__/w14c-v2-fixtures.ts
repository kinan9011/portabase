import {createPrivateKey, createPublicKey, sign as rsaSign} from "node:crypto";
import {canonicalJson} from "@/fork/canonical";
import {ManifestV2} from "@/fork/manifest/schema";
import {kidOfPublicKey} from "@/fork/manifest/sign";
import {SHA_A, signedFixture} from "@/fork/__tests__/w14-fixtures";

/**
 * TEST-ONLY manifest v2 helpers (#139 reader wave). The production writer cannot emit v2, so signing lives here, not in `manifest/sign.ts`.
 * Signature = RSA-2048 PKCS#1 v1.5 + SHA-256 over the canonical JSON bytes, i.e. exactly `openssl dgst -sha256 -sign key.pem manifest.json`.
 * Keys are the throw-away TEST-ONLY keys of `w14-fixtures.ts`.
 */
export function signManifestV2Test(manifest: ManifestV2, privateKeyPem: string): {json: string; sig: Buffer; kid: string} {
    const parsed = ManifestV2.parse(manifest);
    const priv = createPrivateKey(privateKeyPem);
    const kid = kidOfPublicKey(createPublicKey(priv).export({type: "spki", format: "pem"}).toString());
    if (parsed.kid !== kid) throw new Error("manifest kid does not match the signing key");
    const json = canonicalJson(parsed);
    return {json, sig: rsaSign("sha256", Buffer.from(json, "utf8"), priv), kid};
}

/** Raw signing of arbitrary bytes (to sign deliberately INVALID documents so a rejection is proven to come from the schema, not the signature). */
export const signRaw = (json: string, privateKeyPem: string): Buffer => rsaSign("sha256", Buffer.from(json, "utf8"), createPrivateKey(privateKeyPem));

/** A v2 document derived from the v1 fixture: every v1 field unchanged + the three v2 keys. */
export function v2FromV1(v1: ReturnType<typeof signedFixture>["manifest"], o: {composeSha256?: string | null; resourceKey?: string | null; originalPath?: string | null} = {}): ManifestV2 {
    return {
        ...v1, manifest_version: 2, compose_sha256: o.composeSha256 === undefined ? SHA_A : o.composeSha256,
        artifacts: v1.artifacts.map((a) => ({...a, resource_key: o.resourceKey === undefined ? "volume:appdata" : o.resourceKey, original_path: o.originalPath === undefined ? "/srv/app/data" : o.originalPath})),
    };
}

export function signedFixtureV2(o: Parameters<typeof signedFixture>[0] & {v2?: Parameters<typeof v2FromV1>[1]} = {}) {
    const f = signedFixture(o);
    const manifest = v2FromV1(f.manifest, o.v2);
    return {...f, manifest, signed: signManifestV2Test(manifest, f.key.privateKey)};
}
