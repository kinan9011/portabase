import {describe, expect, it} from "vitest";
import {art, kumaInput, kumaInventory, planInput} from "@/fork/__tests__/w16-fixtures";
import {mirrorInput} from "@/fork/__tests__/w22a-fixtures";
import {canonicalJson} from "@/fork/canonical";
import {DbInputSchema, SelectionSchema, sqliteRelativePath} from "@/fork/materialize/types";
import {nonSecretSelection} from "@/fork/restore/load";
import {planRestore} from "@/fork/restore/plan";
import {MappingsV1, PlanInputV1} from "@/fork/restore/schema";
import type {PlanInputV1 as PlanInput} from "@/fork/restore/schema";
import {validateSelection} from "@/fork/stack-policy/validate-selection";

/** #140: the sqlite volume + relative path captured in the stack policy selection defaults the restore plan's sqlite placement. */

/** Plans computed on `main` BEFORE #140 (recorded with the pre-change planner): a policy without a stored placement must keep hashing identically. */
const GOLDEN = {
    kuma: ["952819803a8bf493ac91afab4c5bf94a4e23ec9663d3111b920218dae70885c7", "e0f8a3c2c27fd338a83d8248b01660b45c95d4c3b19924a57f92ddce4103f326"],
    kumaMapped: ["4be23de0904b8fd0dd5115b38a0fb511900f0dcba5c89bd2fe3d879b277942d5", "2288ea0b4ce63b232e36666fe313f6e3954ce30d04555a9a64cf01d4d1370790"],
    plain: ["db6827b12e320bc8fc89d61d2cadd85a13ea463d3c023de97c70a5519fb2779a", "d8b7876e48abf9261a4de17806e7467c7e7c5dcf92020800d6c2a803c9c94189"],
} as const;

const STORED = {"uptime-kuma": {volume: "uptime-kuma_data", relative_path: "kuma.db"}};
const withStored = (stored: Record<string, {volume: string; relative_path: string}> | undefined = STORED, mut?: (i: PlanInput) => void) =>
    kumaInput((i) => { if (stored) i.selection.sqlite_placement = stored; mut?.(i); });
const act = (p: ReturnType<typeof planRestore>["plan"], kind: string) => p.actions.find((a) => a.kind === kind);
const run = (i: PlanInput) => planRestore(i).plan;

describe("#140 planner defaults sqlite placement from the stored selection", () => {
    it("no explicit mapping + stored placement ⇒ replace inside the restored volume, safe, no unresolved decision", () => {
        const p = run(withStored());
        expect(act(p, "restore_sqlite_file")).toMatchObject({op: "replace", risk: "safe", destructive: false, destination: {kind: "volume", name: "uptime-kuma_data", relative_path: "kuma.db"}});
        expect(p.decisions.filter((d) => d.code === "sqlite_placement_unresolved")).toEqual([]);
        expect(p.outcome).toBe("ready");
    });
    it("the defaulted action equals the one an explicit identical mapping gives", () => {
        const viaStored = act(run(withStored()), "restore_sqlite_file");
        const viaMapping = act(run(kumaInput((i) => { i.mappings.sqlite = STORED; })), "restore_sqlite_file");
        expect(viaStored).toEqual(viaMapping);
    });
    it("an explicit mapping always wins over the stored placement", () => {
        const p = run(withStored(STORED, (i) => { i.mappings.sqlite = {"uptime-kuma": {volume: "uptime-kuma_data", relative_path: "other/explicit.db"}}; }));
        expect(act(p, "restore_sqlite_file")).toMatchObject({risk: "safe", destination: {name: "uptime-kuma_data", relative_path: "other/explicit.db"}});
    });
    it("an explicit mapping that is invalid is rejected even when the stored placement is valid (explicit wins, no fallback)", () => {
        const p = run(withStored(STORED, (i) => { i.mappings.sqlite = {"uptime-kuma": {volume: "uptime-kuma_data", relative_path: "../x"}}; }));
        expect(act(p, "restore_sqlite_file")).toMatchObject({risk: "blocked", reasons: ["sqlite_mapping_rejected"]});
    });
    it("neither explicit nor stored ⇒ today's behaviour (stage_only + sqlite_placement_unresolved)", () => {
        const p = run(kumaInput());
        expect(act(p, "restore_sqlite_file")).toMatchObject({op: "stage_only", risk: "needs_approval", reasons: ["sqlite_placement_unresolved"]});
        expect(p.decisions.filter((d) => d.code === "sqlite_placement_unresolved")).toHaveLength(1);
    });
    it("a stored placement for another service does not apply", () => {
        const p = run(withStored({"other-svc": {volume: "uptime-kuma_data", relative_path: "kuma.db"}}));
        expect(act(p, "restore_sqlite_file")).toMatchObject({op: "stage_only", reasons: ["sqlite_placement_unresolved"]});
    });
    it("the stored SOURCE volume is translated to the destination name (project rename, then explicit volume mapping)", () => {
        const renamed = run(withStored(STORED, (i) => { i.mappings.target_project = "uptime-kuma-2"; }));
        expect(act(renamed, "restore_volume")?.destination.name).toBe("uptime-kuma-2_data");
        expect(act(renamed, "restore_sqlite_file")).toMatchObject({risk: "safe", destination: {name: "uptime-kuma-2_data", relative_path: "kuma.db"}});
        const mapped = run(withStored(STORED, (i) => { i.mappings.volumes = {"uptime-kuma_data": "kuma_restored"}; }));
        expect(act(mapped, "restore_sqlite_file")).toMatchObject({risk: "safe", destination: {name: "kuma_restored", relative_path: "kuma.db"}});
    });
    it.each([
        ["absolute", "/abs/kuma.db"], ["dot-dot", "../../etc/x"], ["embedded dot-dot", "a/../b"], ["backslash", "a\\b.db"], ["dollar", "$X/kuma.db"], ["tilde", "~/kuma.db"],
        ["empty (half-set entry)", ""], ["control char", "a\u0000b"],
    ])("a stored relative_path that no longer validates (%s) ⇒ sqlite_mapping_rejected, blocked, never a restore to a wrong path", (_n, relative_path) => {
        const p = run(withStored({"uptime-kuma": {volume: "uptime-kuma_data", relative_path}}));
        const s = act(p, "restore_sqlite_file");
        expect(s).toMatchObject({op: "stage_only", risk: "blocked", reasons: ["sqlite_mapping_rejected"], destination: {kind: "stage", path: null}});
        expect(p.outcome).toBe("blocked");
        expect(p.blockers).toContain("sqlite_mapping_rejected");
    });
    it.each([["unknown volume", "no_such_volume"], ["empty (half-set entry)", ""], ["path-like", "/etc"], ["anonymous", "a".repeat(64)]])("a stored volume that is not restored by this plan (%s) ⇒ sqlite_mapping_rejected", (_n, volume) => {
        const p = run(withStored({"uptime-kuma": {volume, relative_path: "kuma.db"}}));
        expect(act(p, "restore_sqlite_file")).toMatchObject({risk: "blocked", reasons: ["sqlite_mapping_rejected"]});
        expect(p.outcome).toBe("blocked");
    });
    it("a stored volume that this plan does not restore (selective, volume not selected) is rejected, not matched by name", () => {
        const p = run(withStored(STORED, (i) => { i.mode = "selective"; i.mappings.select = ["db:uptime-kuma"]; }));
        expect(act(p, "restore_sqlite_file")).toMatchObject({risk: "blocked", reasons: ["sqlite_mapping_rejected"]});
    });
    it("a stored volume X that this plan does NOT restore is never matched to ANOTHER source volume Y that is mapped to destination name X ⇒ sqlite_mapping_rejected, no replace into Y's destination", () => {
        const p = run(withStored(STORED, (i) => {
            i.mode = "selective";
            i.mappings.select = ["volume:other_vol", "db:uptime-kuma"]; // X = uptime-kuma_data is not selected, so it is not restored
            i.mappings.volumes = {other_vol: "uptime-kuma_data"}; // ...but Y = other_vol lands on the destination name X
            i.artifacts.push(art(24, "volume:other_vol", "volume", "docker-volume"));
        }));
        expect(act(p, "restore_volume")).toMatchObject({destination: {name: "uptime-kuma_data"}}); // the premise: a volume with destination name X IS restored
        const s = act(p, "restore_sqlite_file");
        expect(s).toMatchObject({op: "stage_only", risk: "blocked", reasons: ["sqlite_mapping_rejected"], destination: {kind: "stage", name: null, relative_path: null}});
        expect(p.outcome).toBe("blocked");
    });
    it("mirror: the default applies, renamed into the pbm-… project, and unblocks a sqlite mirror; without it the plan stays blocked as before", () => {
        const base = (stored?: Record<string, {volume: string; relative_path: string}>) => mirrorInput((i) => { i.artifacts.push(art(21, "db:kuma", "db", "sqlite")); if (stored) i.selection.sqlite_placement = stored; });
        expect(run(base()).blockers).toContain("sqlite_placement_unresolved");
        const p = run(base({kuma: {volume: "app_data", relative_path: "kuma.db"}}));
        expect(act(p, "restore_sqlite_file")).toMatchObject({op: "replace", risk: "safe", destination: {kind: "volume", name: "pbm-demo-r1_data", relative_path: "kuma.db"}});
        expect(p.blockers).not.toContain("sqlite_placement_unresolved");
        expect(p.outcome).toBe("ready");
    });
    it("test_restore: the sqlite file goes to scratch exactly as before, whatever is stored", () => {
        const t = (stored?: Record<string, {volume: string; relative_path: string}>) => kumaInput((i) => {
            i.purpose = "test_restore"; i.target.environments = [{id: i.target.environments[0].id, name: "t", host_role: "test", allowed_path_roots: [], facts_fresh: true}]; i.stack.contains_personal_data = false;
            if (stored) i.selection.sqlite_placement = stored;
        });
        const without = act(run(t()), "restore_sqlite_file");
        expect(without?.destination.kind).toBe("path");
        expect(act(run(t(STORED)), "restore_sqlite_file")).toEqual(without);
        expect(act(run(t({"uptime-kuma": {volume: "x", relative_path: "../bad"}})), "restore_sqlite_file")).toEqual(without);
    });
});

describe("#140 plan hash", () => {
    const h = (i: PlanInput) => { const r = planRestore(i); return [r.inputsDigest, r.planHash]; };
    it("no churn: policies without a stored placement hash exactly as before the change (golden values from main)", () => {
        expect(h(kumaInput())).toEqual(GOLDEN.kuma);
        expect(h(kumaInput((i) => { i.mappings.sqlite = STORED; }))).toEqual(GOLDEN.kumaMapped);
        expect(h(planInput())).toEqual(GOLDEN.plain);
    });
    it("an empty placement object is the same as none (no key enters the canonical input)", () => {
        expect(h(withStored({}))).toEqual(GOLDEN.kuma);
    });
    it("the hash changes when a placement is stored, and when the stored placement changes; same placement ⇒ same hash", () => {
        const a = h(withStored());
        expect(a[1]).not.toBe(GOLDEN.kuma[1]);
        expect(h(withStored())).toEqual(a);
        expect(h(withStored({"uptime-kuma": {volume: "uptime-kuma_data", relative_path: "db/kuma.db"}}))[1]).not.toBe(a[1]);
        expect(h(withStored({"uptime-kuma": {volume: "uptime-kuma_data", relative_path: "kuma.db"}}))[0]).toBe(a[0]);
    });
    it("the defaulted placement is bound by the hash even though the explicit-mapping plan has identical actions", () => {
        const viaStored = planRestore(withStored());
        const viaMapping = planRestore(kumaInput((i) => { i.mappings.sqlite = STORED; }));
        expect(viaStored.plan.actions).toEqual(viaMapping.plan.actions);
        expect(viaStored.planHash).not.toBe(viaMapping.planHash);
    });
});

describe("#140 schemas", () => {
    const old = {kind: "sqlite", path: "/fork-sqlite/kuma.db"};
    it("backward compat: a stored sqlite entry without the new fields parses unchanged; the whole old selection parses to the same value", () => {
        expect(DbInputSchema.parse(old)).toEqual(old);
        const oldSel = {includeKeys: [], excludeKeys: [], composeMethod: "snapshot", bindMethod: "archive", databases: {kuma: old}, manual: [], stop: []};
        expect(SelectionSchema.parse(oldSel)).toEqual(oldSel);
        expect(canonicalJson(SelectionSchema.parse(oldSel))).toBe(canonicalJson(oldSel));
    });
    it("a placement parses; unknown keys and over-long values are rejected", () => {
        expect(DbInputSchema.parse({...old, volume: "app_data", relative_path: "db/app.db"})).toMatchObject({volume: "app_data", relative_path: "db/app.db"});
        expect(DbInputSchema.safeParse({...old, volume: "app_data", extra: 1}).success).toBe(false);
        expect(DbInputSchema.safeParse({...old, volume: "v".repeat(256)}).success).toBe(false);
        expect(DbInputSchema.safeParse({...old, relative_path: "p".repeat(1025)}).success).toBe(false);
    });
    it("a stored value that fails the RULES still parses (the planner rejects it, the selection is not silently dropped)", () => {
        expect(DbInputSchema.safeParse({...old, volume: "/etc", relative_path: "../x"}).success).toBe(true);
    });
    it("PlanInputV1.selection.sqlite_placement: optional, strict, bounded", () => {
        const base = kumaInput();
        expect(PlanInputV1.safeParse(base).success).toBe(true);
        expect(PlanInputV1.safeParse({...base, selection: {...base.selection, sqlite_placement: STORED}}).success).toBe(true);
        expect(PlanInputV1.safeParse({...base, selection: {...base.selection, sqlite_placement: {"uptime-kuma": {...STORED["uptime-kuma"], x: 1}}}}).success).toBe(false);
        expect(PlanInputV1.safeParse({...base, selection: {...base.selection, sqlite_placement: {"uptime-kuma": {volume: "v".repeat(256), relative_path: "a"}}}}).success).toBe(false);
        expect(PlanInputV1.safeParse({...base, selection: {...base.selection, sqlite_placement: {"bad name!": STORED["uptime-kuma"]}}}).success).toBe(false);
        expect(PlanInputV1.safeParse({...base, selection: {...base.selection, extra: 1}}).success).toBe(false);
    });
    it("mappings.sqlite keeps its bounds (shared constants)", () => {
        const m = (sqlite: unknown) => MappingsV1.safeParse({target_project: null, restore_root: null, volumes: null, select: null, sqlite}).success;
        expect(m({"uptime-kuma": {volume: "v".repeat(255), relative_path: "p".repeat(1024)}})).toBe(true);
        expect(m({"uptime-kuma": {volume: "v".repeat(256), relative_path: "p"}})).toBe(false);
        expect(m({"uptime-kuma": {volume: "v", relative_path: "p".repeat(1025)}})).toBe(false);
    });
});

describe("#140 shared relative-path rule (same validator for mapping, selection and planner)", () => {
    it.each(["kuma.db", "db/app.db", "a/b/c.sqlite3", "with space.db"])("accepts %j unchanged", (p) => expect(sqliteRelativePath(p)).toBe(p));
    it.each(["", "/abs", "..", "../x", "a/../b", "a\\b", "$X/a", "~/a", "a\u0001b", "a".repeat(1025), 5, null, undefined])("rejects %j", (p) => expect(sqliteRelativePath(p)).toBeNull());
});

describe("#140 configure-time validation (validateSelection)", () => {
    const inv = () => { const i = kumaInventory(); i.services[0] = {...i.services[0], database_hint: {engine: "sqlite", basis: "mount"}}; return i; };
    const sel = (extra: Record<string, unknown>) => SelectionSchema.parse({databases: {"uptime-kuma": {kind: "sqlite", path: "/app/data/kuma.db", ...extra}}});
    const codes = (extra: Record<string, unknown>) => validateSelection(inv(), sel(extra), []).filter((x) => x.field === "databases:uptime-kuma").map((x) => x.code);
    it("no placement ⇒ no placement issue (backward compatible)", () => expect(codes({})).toEqual([]));
    it("valid volume + relative path ⇒ no issue", () => expect(codes({volume: "uptime-kuma_data", relative_path: "kuma.db"})).toEqual([]));
    it.each([["absolute", "/abs/kuma.db"], ["dot-dot", "../x"], ["embedded dot-dot", "a/../b"], ["backslash", "a\\b"], ["dollar", "$X"], ["tilde", "~/x"], ["empty", ""]])("relative path %s ⇒ sqlite_relative_path_invalid", (_n, relative_path) => {
        expect(codes({volume: "uptime-kuma_data", relative_path})).toEqual(["sqlite_relative_path_invalid"]);
    });
    it.each([["unknown volume", "nope"], ["path-like", "/var/lib/docker"], ["dot-dot", ".."], ["anonymous", "a".repeat(64)], ["empty", ""]])("volume %s ⇒ sqlite_volume_invalid", (_n, volume) => {
        expect(codes({volume, relative_path: "kuma.db"})).toEqual(["sqlite_volume_invalid"]);
    });
    it("relative_path set with NO volume ⇒ exactly sqlite_volume_invalid", () => {
        expect(codes({relative_path: "kuma.db"})).toEqual(["sqlite_volume_invalid"]);
    });
    it("a syntactically valid volume name that is not a volume of THIS stack's inventory ⇒ exactly sqlite_volume_invalid", () => {
        expect(inv().volumes.map((v) => v.name)).not.toContain("valid_but_absent");
        expect(codes({volume: "valid_but_absent", relative_path: "kuma.db"})).toEqual(["sqlite_volume_invalid"]);
        expect(codes({volume: "uptime-kuma_data", relative_path: "kuma.db"})).toEqual([]); // the same shape with an inventory volume is accepted
    });
    it("half-set ⇒ the missing half is reported", () => {
        expect(codes({volume: "uptime-kuma_data"})).toEqual(["sqlite_relative_path_invalid"]);
        expect(codes({relative_path: "kuma.db"})).toEqual(["sqlite_volume_invalid"]);
    });
});

describe("#140 loader subset of the stored selection (nonSecretSelection)", () => {
    const sel = (databases: Record<string, unknown>) => ({databases});
    it("old stored policy (no placement fields) ⇒ sqlite path only, no placement: the planner input is unchanged", () => {
        expect(nonSecretSelection(sel({kuma: {kind: "sqlite", path: "/fork-sqlite/kuma.db"}}))).toEqual({sqlite: {kuma: "/fork-sqlite/kuma.db"}, manual: [], placement: {}});
        expect(nonSecretSelection(undefined)).toEqual({sqlite: {}, manual: [], placement: {}});
        expect(nonSecretSelection({bogus: 1})).toEqual({sqlite: {}, manual: [], placement: {}});
    });
    it("stored placement is passed through raw; a half-set entry gets an empty string for the missing part (⇒ rejected by the planner)", () => {
        const r = nonSecretSelection(sel({a: {kind: "sqlite", path: "/x/a.db", volume: "a_data", relative_path: "a.db"}, b: {kind: "sqlite", path: "/x/b.db", volume: "b_data"}, c: {kind: "sqlite", path: "/x/c.db", relative_path: "c.db"}}));
        expect(r.placement).toEqual({a: {volume: "a_data", relative_path: "a.db"}, b: {volume: "b_data", relative_path: ""}, c: {volume: "", relative_path: "c.db"}});
    });
    it("a placement is never carried for a dump database or an entry whose agent path is not a safe absolute path", () => {
        const r = nonSecretSelection(sel({d: {kind: "dump", host: "db"}, e: {kind: "sqlite", path: "/a/../b.db", volume: "v", relative_path: "x"}}));
        expect(r).toEqual({sqlite: {}, manual: [], placement: {}});
    });
    it("end to end through the planner: the loader subset feeds a defaulted placement", () => {
        const r = nonSecretSelection(sel({"uptime-kuma": {kind: "sqlite", path: "/fork-sqlite/uptime-kuma/kuma.db", volume: "uptime-kuma_data", relative_path: "kuma.db"}}));
        const p = run(kumaInput((i) => { i.selection.sqlite = r.sqlite; i.selection.sqlite_placement = r.placement; }));
        expect(act(p, "restore_sqlite_file")).toMatchObject({op: "replace", risk: "safe"});
    });
});
