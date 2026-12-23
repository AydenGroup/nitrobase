import { describe, expect, it } from "vitest";
import { type DrillStalePolicy, isDrillStale } from "./drill-stale";

const now = new Date("2026-12-24T07:37:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
const policy = (over: Partial<DrillStalePolicy> = {}): DrillStalePolicy => ({
	appId: "app-1",
	enabled: true,
	drillCron: "0 4 * * 3",
	drillEnabledAt: daysAgo(30),
	createdAt: daysAgo(60),
	...over,
});

describe("isDrillStale", () => {
	it("alerts when drills are scheduled but none passed in the window", () => {
		expect(isDrillStale(policy(), null, now, 14)).toBe(true);
		expect(isDrillStale(policy(), daysAgo(15), now, 14)).toBe(true);
		expect(isDrillStale(policy(), daysAgo(14), now, 14)).toBe(true);
	});

	it("stays quiet with a recent passed drill", () => {
		expect(isDrillStale(policy(), daysAgo(13), now, 14)).toBe(false);
		expect(isDrillStale(policy(), daysAgo(0.1), now, 14)).toBe(false);
	});

	it("never judges policies without a drill schedule, or paused ones", () => {
		expect(isDrillStale(policy({ drillCron: null }), null, now, 14)).toBe(
			false,
		);
		expect(isDrillStale(policy({ enabled: false }), null, now, 14)).toBe(false);
	});

	it("waits the window from when drills were turned on", () => {
		// Old policy, drills turned on 3 days ago: not late yet.
		expect(
			isDrillStale(policy({ drillEnabledAt: daysAgo(3) }), null, now, 14),
		).toBe(false);
		// Turned on before the column existed: the policy's creation counts.
		expect(
			isDrillStale(
				policy({ drillEnabledAt: null, createdAt: daysAgo(20) }),
				null,
				now,
				14,
			),
		).toBe(true);
		expect(
			isDrillStale(
				policy({ drillEnabledAt: null, createdAt: daysAgo(5) }),
				null,
				now,
				14,
			),
		).toBe(false);
	});
});
