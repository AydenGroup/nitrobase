import { describe, expect, it } from "vitest";
import {
	type DrillStalePolicy,
	drillWindowStart,
	isDrillStale,
} from "./drill-stale";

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

describe("drillWindowStart", () => {
	const saved = policy();

	it("starts when drills get scheduled, keeps it while they stay on", () => {
		expect(
			drillWindowStart(null, { enabled: true, drillCron: "0 4 * * 3" }, now),
		).toBe(now);
		expect(
			drillWindowStart(
				policy({ drillCron: null, drillEnabledAt: null }),
				{ enabled: true, drillCron: "0 4 * * 3" },
				now,
			),
		).toBe(now);
		expect(
			drillWindowStart(saved, { enabled: true, drillCron: "0 5 * * 1" }, now),
		).toEqual(saved.drillEnabledAt);
		expect(
			drillWindowStart(
				policy({ drillEnabledAt: null }),
				{ enabled: true, drillCron: "0 4 * * 3" },
				now,
			),
		).toEqual(saved.createdAt);
		expect(
			drillWindowStart(saved, { enabled: true, drillCron: null }, now),
		).toBeNull();
	});

	it("restarts when a paused policy is turned on again", () => {
		const paused = policy({ enabled: false });
		const start = drillWindowStart(
			paused,
			{ enabled: true, drillCron: "0 4 * * 3" },
			now,
		);
		expect(start).toBe(now);
		// So the next morning's check does not alert.
		const tomorrow = new Date(now.getTime() + 86_400_000);
		expect(
			isDrillStale(
				policy({ drillEnabledAt: start }),
				daysAgo(40),
				tomorrow,
				14,
			),
		).toBe(false);
		// Pausing keeps the start (nothing is judged while off).
		expect(
			drillWindowStart(saved, { enabled: false, drillCron: "0 4 * * 3" }, now),
		).toEqual(saved.drillEnabledAt);
	});
});
