import {describe, expect, it} from "vitest";
import {ARCANE_SUPPORTED_MAJOR, isSupportedArcaneVersion} from "@/fork/arcane/endpoints";

/** W29a: the Arcane version gate is major-only (3.x); v2 paths no longer exist in v3, so v2 and unknown majors are refused. */
describe("isSupportedArcaneVersion", () => {
    it("accepts any 3.x, with or without a leading v", () => {
        expect(ARCANE_SUPPORTED_MAJOR).toBe(3);
        for (const v of ["3.0.0", "3.1.1", "v3.2.0", "3.10.0-rc1", " 3.1.1 "]) expect(isSupportedArcaneVersion(v), v).toBe(true);
    });
    it("refuses v2, a future major, and anything malformed", () => {
        for (const v of ["2.17.3", "v2.17.3", "4.0.0", "30.1.0", "", "abc", "v", "3", "x3.1.1", "03x.1"]) expect(isSupportedArcaneVersion(v), v).toBe(false);
    });
});
