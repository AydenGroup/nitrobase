import { describe, expect, it } from "vitest";
import {
	buildSchedule,
	defaultDrillCron,
	isValidCron,
	minIntervalMinutes,
	missedRunAt,
	nextRunAt,
	parseSchedule,
} from "./cron";

describe("schedule form", () => {
	it("reads presets back from cron and writes them", () => {
		expect(parseSchedule("0 4 * * *")).toEqual({
			preset: "daily",
			hour: 4,
			weekday: 0,
		});
		expect(parseSchedule("0 22 * * 5")).toEqual({
			preset: "weekly",
			hour: 22,
			weekday: 5,
		});
		expect(parseSchedule("*/5 * * * *").preset).toBe("custom");
		expect(buildSchedule({ preset: "weekly", hour: 2, weekday: 1 }, "")).toBe(
			"0 2 * * 1",
		);
		expect(
			buildSchedule({ preset: "custom", hour: 0, weekday: 0 }, " 1 2 * * * "),
		).toBe("1 2 * * *");
	});

	it("gives the next tick, null for invalid cron", () => {
		expect(
			nextRunAt("0 3 * * *", {
				timezone: "UTC",
				after: new Date("2026-10-01T04:00:00Z"),
			})?.toISOString(),
		).toBe("2026-10-02T03:00:00.000Z");
		expect(nextRunAt("not a cron")).toBeNull();
	});
});

describe("missedRunAt", () => {
	const daily = "0 3 * * *";
	it("detects a tick missed while down", () => {
		expect(
			missedRunAt({
				cron: daily,
				lastRunAt: new Date("2026-10-01T03:00:05Z"),
				createdAt: new Date("2026-09-01T00:00:00Z"),
				now: new Date("2026-10-02T09:00:00Z"),
				timezone: "UTC",
			})?.toISOString(),
		).toBe("2026-10-02T03:00:00.000Z");
	});
	it("is null when the last run is the latest tick", () => {
		expect(
			missedRunAt({
				cron: daily,
				lastRunAt: new Date("2026-10-02T03:00:05Z"),
				createdAt: new Date("2026-09-01T00:00:00Z"),
				now: new Date("2026-10-02T09:00:00Z"),
				timezone: "UTC",
			}),
		).toBeNull();
	});
	it("uses the creation time before the first run", () => {
		expect(
			missedRunAt({
				cron: daily,
				lastRunAt: null,
				createdAt: new Date("2026-10-02T08:00:00Z"),
				now: new Date("2026-10-02T09:00:00Z"),
				timezone: "UTC",
			}),
		).toBeNull();
	});
});

describe("cron validation", () => {
	it("validates and measures intervals", () => {
		expect(isValidCron("0 3 * * *")).toBe(true);
		expect(isValidCron("not cron")).toBe(false);
		expect(minIntervalMinutes("*/5 * * * *")).toBe(5);
		expect(minIntervalMinutes("0 3 * * 0")).toBe(7 * 24 * 60);
	});
});

describe("defaultDrillCron", () => {
	it("is a stable weekly preset at 04:00 or 05:00, spread by seed", () => {
		const seeds = Array.from({ length: 200 }, (_, index) => `app-${index}`);
		const crons = seeds.map(defaultDrillCron);
		for (const cron of crons) {
			expect(cron).toMatch(/^0 [45] \* \* [0-6]$/);
			expect(isValidCron(cron)).toBe(true);
			expect(parseSchedule(cron).preset).toBe("weekly");
			// At most weekly: never below the drill minimum interval (1 day).
			expect(minIntervalMinutes(cron)).toBeGreaterThanOrEqual(7 * 1440);
		}
		expect(defaultDrillCron("app-1")).toBe(defaultDrillCron("app-1"));
		expect(new Set(crons).size).toBe(14);
	});
});
