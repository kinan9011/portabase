import {describe, expect, it} from "vitest";
import {ENV_REMOVE_RATE_LIMIT} from "@/fork/arcane/environment-service";
import {isOrphanEnvironment} from "@/fork/arcane/orphan";

const row = (o: Partial<Parameters<typeof isOrphanEnvironment>[0]> = {}) => ({enabled: false, lastSyncStatus: "error" as string | null, lastSyncErrorClass: "not_found" as string | null, ...o});

describe("isOrphanEnvironment (#231): only disabled + marked gone by reconcile", () => {
    it("disabled + error/not_found is an orphan", () => expect(isOrphanEnvironment(row())).toBe(true));
    it("an enabled gone row is not (the owner must disable it first)", () => expect(isOrphanEnvironment(row({enabled: true}))).toBe(false));
    it.each([null, "ok", "partial"])("a row the last sync saw as present (status %s) is never an orphan", (s) =>
        expect(isOrphanEnvironment(row({lastSyncStatus: s, lastSyncErrorClass: null}))).toBe(false));
    it.each([null, "ok", "partial"])("a stale `not_found` class never counts without status `error` (status %s)", (s) =>
        expect(isOrphanEnvironment(row({lastSyncStatus: s, lastSyncErrorClass: "not_found"}))).toBe(false));
    it.each([null, "unreachable", "deadline", "permission"])("a failed sync that is not `not_found` (class %s) is not an orphan", (c) =>
        expect(isOrphanEnvironment(row({lastSyncErrorClass: c}))).toBe(false));
});

describe("removal rate limit is pinned (#231)", () => {
    it("6 attempts per minute", () => expect(ENV_REMOVE_RATE_LIMIT).toEqual({limit: 6, windowMs: 60_000}));
});
