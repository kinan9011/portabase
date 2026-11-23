import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {type FakeArcane, startFakeArcane } from "@/fork/__tests__/fake-arcane";
import {ArcaneClient} from "@/fork/arcane/client";
import {parseAllowlist} from "@/fork/net/guard";

/** W29a: the fake models the v3 surface; the v2 paths 404 (like the real v3), so a regression to them shows up loudly. */
let fake: FakeArcane;
let unknown: FakeArcane;
const client = (f: FakeArcane) => ArcaneClient.create({baseUrl: f.url, apiKey: f.state.validKey, allowlist: parseAllowlist("127.0.0.1"), sleep: async () => {}});
const raw = (f: FakeArcane, p: string) => fetch(`${f.url}${p}`, {headers: {"x-api-key": f.state.validKey}});

beforeAll(async () => {
    fake = await startFakeArcane();
    unknown = await startFakeArcane({unknownTotal: true, lists: {"0": {volumes: Array.from({length: 250}, (_, i) => ({id: `v${i}`, name: `vol-${i}`}))}}});
});
afterAll(async () => { await fake.close(); await unknown.close(); });

describe("fake Arcane v3", () => {
    it("serves /api/agents and the scoped lists; reports version 3.1.1", async () => {
        const c = await client(fake);
        expect(await c.getVersion()).toBe("3.1.1");
        expect((await c.listEnvironments()).map((e) => e.id)).toEqual(["0", "e9"]);
        expect(await c.listContainers("0")).toEqual([]);
        expect((await c.listOwnerKeys()).map((k) => k.id)).toContain("key-1");
    });
    it("the v2 paths answer 404 (nothing in the client requests them); a 404 from the fake maps to not_found", async () => {
        for (const p of ["/api/environments", "/api/environments/0/containers", "/api/auth/me/api-keys"]) expect((await raw(fake, p)).status, p).toBe(404);
        fake.requests.length = 0;
        const c = await ArcaneClient.create({baseUrl: fake.url, apiKey: fake.state.validKey, allowlist: parseAllowlist("127.0.0.1"), sleep: async () => {}, allowProjectsRead: true});
        await expect(c.readProjectFiles("0", "no-such-project")).rejects.toMatchObject({errorClass: "not_found"}); // fake: 404 for an unknown compose
        await c.listEnvironments();
        await c.listOwnerKeys();
        expect(fake.requests.map((r) => r.path.split("?")[0])).toEqual(["/api/agents/0/projects/no-such-project/compose", "/api/agents", "/api/auth/me/apikeys"]);
    });
    it("unknownTotal answers pagination.totalItems -1 and the client still reads all 250 items", async () => {
        const body = await (await raw(unknown, "/api/agents/0/volumes?limit=100&start=0")).json();
        expect(body.pagination.totalItems).toBe(-1);
        expect(await (await client(unknown)).listVolumes("0")).toHaveLength(250);
    });
});
