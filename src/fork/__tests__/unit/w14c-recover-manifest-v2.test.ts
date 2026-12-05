import {execFileSync, spawnSync} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {describe, expect, it} from "vitest";
import {ManifestAny} from "@/fork/manifest/schema";
import {artifactFacts, signedFixture} from "@/fork/__tests__/w14-fixtures";
import {signedFixtureV2} from "@/fork/__tests__/w14c-v2-fixtures";

/**
 * #139: the offline CLI's jq schema gate (`validate_manifest` in portabase-recover) accepts manifest_version 1 or 2, each strict.
 * The shell harness (scripts/fork/recover/tests/run.sh) needs restic + rclone, so the gate is exercised here at jq level: the EXACT program text is
 * extracted from the script and run with `jq -e` on documents built by the TS fixtures (artifact names are valid for the CLI's allow-list).
 */
const hasJq = (() => { try { execFileSync("jq", ["--version"], {stdio: "ignore"}); return true; } catch { return false; } })();
const SCRIPT = readFileSync(path.join(process.cwd(), "scripts/fork/recover/portabase-recover"), "utf8");
const PROGRAM = (() => {
    const m = /validate_manifest\(\) \{\n\s*jq -e '([\s\S]*?)' "\$MANIFEST"/.exec(SCRIPT);
    if (!m) throw new Error("validate_manifest jq program not found");
    return m[1];
})();

const dir = hasJq ? mkdtempSync(path.join(tmpdir(), "w14c-jq-")) : "";
let n = 0;
const gate = (doc: unknown): boolean => {
    const f = path.join(dir, `m${n++}.json`);
    writeFileSync(f, typeof doc === "string" ? doc : JSON.stringify(doc));
    return spawnSync("jq", ["-e", PROGRAM, f], {stdio: "ignore"}).status === 0;
};
const arts = [artifactFacts({sourceName: "db: main"}), artifactFacts({sourceName: "volume: appdata", engine: "docker-volume"})];
const v1Doc = () => JSON.parse(JSON.stringify(signedFixture({artifacts: arts}).manifest)) as Record<string, any>;
const v2Doc = () => JSON.parse(JSON.stringify(signedFixtureV2({artifacts: arts}).manifest)) as Record<string, any>;

describe.skipIf(!hasJq)("#139 portabase-recover jq gate: manifest v1 + v2", () => {
    it("the extracted program is the real gate (version clause present, rest of the v1 checks intact)", () => {
        expect(PROGRAM).toContain("manifest_version==1");
        expect(PROGRAM).toContain("manifest_version==2");
        for (const frag of ['def src:', '"crash_consistent_files","engine_dump","mixed","unknown","stopped"', "(.plaintext_size==null", "compose_project"]) expect(PROGRAM).toContain(frag);
    });

    it("v1 regression: a v1 document is accepted; the old rejections still hold", () => {
        expect(gate(v1Doc())).toBe(true);
        const a = v1Doc(); a.unexpected_extra_field = 1; expect(gate(a)).toBe(false);                 // the old `bad-schema` fixture
        const b = v1Doc(); b.rp.consistency_level = "frozen"; expect(gate(b)).toBe(false);          // `consistency-future`
        const c = v1Doc(); c.artifacts[0].source_name = "db: a;b"; expect(gate(c)).toBe(false);      // injection fixtures
        const d = v1Doc(); d.artifacts[0].source_name = "db: ../x"; expect(gate(d)).toBe(false);
        const e = v1Doc(); e.artifacts[0].location = "/abs/path"; expect(gate(e)).toBe(false);
        const f = v1Doc(); f.artifacts[0].plaintext_sha256 = "A".repeat(64); expect(gate(f)).toBe(false);
        const g = v1Doc(); g.rp.stack_id = "nope"; expect(gate(g)).toBe(false);
        const h = v1Doc(); h.inventory = {schema_version: 1, stack: {compose_project: "Bad Name"}}; expect(gate(h)).toBe(false);
    });

    it("v2: accepted with values, with all-null fields and at the length limits", () => {
        expect(gate(v2Doc())).toBe(true);
        const a = v2Doc(); a.compose_sha256 = null; for (const x of a.artifacts) { x.resource_key = null; x.original_path = null; } expect(gate(a)).toBe(true);
        const b = v2Doc(); b.artifacts[0].resource_key = "k".repeat(256); b.artifacts[0].original_path = "p".repeat(1024); expect(gate(b)).toBe(true);
    });

    it("v2: each new field missing is rejected (incl. on only one of several artifacts)", () => {
        const a = v2Doc(); delete a.compose_sha256; expect(gate(a)).toBe(false);
        const b = v2Doc(); delete b.artifacts[0].resource_key; expect(gate(b)).toBe(false);
        const c = v2Doc(); delete c.artifacts[1].original_path; expect(gate(c)).toBe(false);
    });

    it("v2: wrong type, over length and bad hex are rejected", () => {
        for (const bad of [1, true, {}, []]) {
            const a = v2Doc(); a.compose_sha256 = bad; expect(gate(a), `compose ${JSON.stringify(bad)}`).toBe(false);
            const b = v2Doc(); b.artifacts[0].resource_key = bad; expect(gate(b), `rk ${JSON.stringify(bad)}`).toBe(false);
            const c = v2Doc(); c.artifacts[0].original_path = bad; expect(gate(c), `op ${JSON.stringify(bad)}`).toBe(false);
        }
        const a = v2Doc(); a.artifacts[0].resource_key = "k".repeat(257); expect(gate(a)).toBe(false);
        const b = v2Doc(); b.artifacts[0].resource_key = ""; expect(gate(b)).toBe(false);
        const c = v2Doc(); c.artifacts[0].original_path = "p".repeat(1025); expect(gate(c)).toBe(false);
        for (const bad of ["A".repeat(64), "a".repeat(63), "a".repeat(65), "g".repeat(64), "", "sha256:" + "a".repeat(64)]) { const d = v2Doc(); d.compose_sha256 = bad; expect(gate(d), bad).toBe(false); }
    });

    it("strict key sets: v2 with an extra key (top level or artifact) is rejected; v1 carrying any v2-only key is rejected", () => {
        const a = v2Doc(); a.evil = 1; expect(gate(a)).toBe(false);
        const b = v2Doc(); b.artifacts[0].evil = 1; expect(gate(b)).toBe(false);
        const c = v1Doc(); c.compose_sha256 = null; expect(gate(c)).toBe(false);
        const d = v1Doc(); d.artifacts[0].resource_key = null; expect(gate(d)).toBe(false);
        const e = v1Doc(); e.artifacts[1].original_path = null; expect(gate(e)).toBe(false);
    });

    it("versions other than 1 and 2 are rejected: 0, 3, '2', null, missing", () => {
        for (const bad of [0, 3, "2", "1", null, 2.5]) {
            const a = v2Doc(); a.manifest_version = bad; expect(gate(a), String(bad)).toBe(false);
            const b = v1Doc(); b.manifest_version = bad; expect(gate(b), String(bad)).toBe(false);
        }
        const a = v2Doc(); delete a.manifest_version; expect(gate(a)).toBe(false);
    });

    it("the CLI gate and the TS reader agree on every case above (same accept/reject)", () => {
        const cases: Record<string, any>[] = [];
        const add = (mk: () => Record<string, any>, f: (d: any) => void) => { const d = mk(); f(d); cases.push(d); };
        add(v1Doc, () => {}); add(v2Doc, () => {});
        add(v2Doc, (d) => { delete d.compose_sha256; }); add(v2Doc, (d) => { delete d.artifacts[0].resource_key; }); add(v2Doc, (d) => { delete d.artifacts[0].original_path; });
        add(v2Doc, (d) => { d.compose_sha256 = "A".repeat(64); }); add(v2Doc, (d) => { d.artifacts[0].resource_key = ""; }); add(v2Doc, (d) => { d.artifacts[0].original_path = "p".repeat(1025); });
        add(v2Doc, (d) => { d.evil = 1; }); add(v2Doc, (d) => { d.artifacts[0].evil = 1; });
        add(v1Doc, (d) => { d.compose_sha256 = null; }); add(v1Doc, (d) => { d.artifacts[0].resource_key = null; }); add(v1Doc, (d) => { d.artifacts[0].original_path = null; });
        add(v2Doc, (d) => { d.manifest_version = 3; }); add(v2Doc, (d) => { d.manifest_version = 0; }); add(v2Doc, (d) => { d.manifest_version = "2"; });
        for (const d of cases) expect(gate(d), JSON.stringify(d).slice(0, 80)).toBe(ManifestAny.safeParse(d).success);
    });

    it("the CLI never reads the new fields yet (reader-only wave): no jq outside the gate mentions them", () => {
        const outside = SCRIPT.replace(PROGRAM, "").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
        expect(/resource_key|original_path|compose_sha256/.test(outside)).toBe(false);
    });

    it("cleanup", () => { rmSync(dir, {recursive: true, force: true}); });
});
