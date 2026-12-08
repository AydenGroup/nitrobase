import { beforeEach, describe, expect, it, vi } from "vitest";

/** Restore drill schedules: their own cron and minimum interval. */

const schedule = vi.fn();
const unschedule = vi.fn();

vi.mock("@lingui/core/macro", () => ({
	msg: (descriptor: { id: string }) => descriptor,
}));
vi.mock("#/db/index.ts", () => ({ db: {} }));
vi.mock("#/config/server.ts", () => ({
	getConfig: () => ({
		BACKUP_DRILL_MIN_INTERVAL_MINUTES: 1440,
		BACKUP_MIN_INTERVAL_MINUTES: 60,
	}),
}));
vi.mock("#/server/services/scheduler.ts", () => ({ schedule, unschedule }));
vi.mock("#/features/servers/servers.server.ts", () => ({}));
vi.mock("./rclone.server", () => ({}));
vi.mock("#/features/apps/apps.server.ts", () => ({}));
vi.mock("#/features/deployments/deployments.server.ts", () => ({}));
vi.mock("#/server/services/audit.ts", () => ({}));
vi.mock("./destinations.server", () => ({}));
vi.mock("./jobs.server", () => ({}));
vi.mock("./self-backup.server", () => ({}));
vi.mock("./drill.server", () => ({}));

const { assertDrillSchedule, refreshDrillSchedule } = await import(
	"./policies.server"
);

beforeEach(() => {
	schedule.mockClear();
	unschedule.mockClear();
});

describe("drill schedule", () => {
	it("refuses drills more often than BACKUP_DRILL_MIN_INTERVAL_MINUTES", () => {
		expect(() => assertDrillSchedule("0 3 * * *")).not.toThrow();
		expect(() => assertDrillSchedule("0 */6 * * *")).toThrow(
			expect.objectContaining({ code: "BACKUP_DRILL_TOO_FREQUENT" }),
		);
		expect(() => assertDrillSchedule("not a cron")).toThrow(
			expect.objectContaining({ code: "BACKUP_POLICY_CRON_INVALID" }),
		);
	});

	it("registers drill:<policy> on its own cron, and drops it when turned off", () => {
		const policy = { id: "p1", target: "app", drillCron: "0 4 * * 0" };
		refreshDrillSchedule(policy as never);
		expect(unschedule).toHaveBeenCalledWith("drill:p1");
		expect(schedule).toHaveBeenCalledWith(
			"drill:p1",
			"0 4 * * 0",
			expect.any(Function),
		);
		schedule.mockClear();
		refreshDrillSchedule({ ...policy, drillCron: null } as never);
		expect(schedule).not.toHaveBeenCalled();
	});
});
