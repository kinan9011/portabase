import {describe, expect, it} from "vitest";
import {AGENT_POLL_MAX_SECONDS, CAPABILITY_MAX_AGE_MS, CAPABILITY_STALE_POLLS, capabilitiesStale} from "@/fork/agent-channel/vocab";

// #156 part 1: pure freshness rule of the restore enqueue (the enqueue wiring is covered by integration/w17-restore-enqueue).
const NOW = new Date("2026-12-05T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe("capability freshness (#156)", () => {
    it("pins the constants: 3 polls of the longest agent poll interval = 15 min", () => {
        expect(AGENT_POLL_MAX_SECONDS).toBe(300);
        expect(CAPABILITY_STALE_POLLS).toBe(3);
        expect(CAPABILITY_MAX_AGE_MS).toBe(15 * 60_000);
    });
    it("a report exactly at the limit is fresh, one millisecond older is stale", () => {
        expect(capabilitiesStale(ago(CAPABILITY_MAX_AGE_MS), NOW)).toBe(false);
        expect(capabilitiesStale(ago(CAPABILITY_MAX_AGE_MS + 1), NOW)).toBe(true);
    });
    it("a recent report and a report from the future (clock skew) are fresh", () => {
        expect(capabilitiesStale(ago(1_000), NOW)).toBe(false);
        expect(capabilitiesStale(ago(-60_000), NOW)).toBe(false);
    });
    it("never reported (null) is not 'stale': the capability check refuses it", () => expect(capabilitiesStale(null, NOW)).toBe(false));
});
