import { beforeEach, describe, expect, it, vi } from "vitest";

const jobs = new Map<string, { pattern: string; task: () => unknown }>();
vi.mock("#/server/services/scheduler.ts", () => ({
	schedule: (name: string, pattern: string, task: () => unknown) => {
		jobs.set(name, { pattern, task });
	},
}));
vi.mock("#/config/server.ts", () => ({
	getConfig: () => ({
		CERT_SCAN_CRON: "0 3 * * *",
		BACKUP_STALE_CRON: "0 8 * * *",
		BACKUP_STALE_DAYS: 2,
		BACKUP_DRILL_STALE_DAYS: 14,
		RATE_LIMIT_PRUNE_CRON: "0 * * * *",
		PLATFORM_RETENTION_CRON: "0 2 * * *",
		LOGIN_RATE_WINDOW_MS: 1,
		TWO_FACTOR_RATE_WINDOW_MS: 1,
	}),
}));
const select = vi.fn();
vi.mock("#/db/index.ts", () => ({ db: { select: () => select() } }));

describe("stale backup and stale drill checks", () => {
	beforeEach(() => {
		jobs.clear();
		select.mockReset();
	});

	it("run as separate jobs: one failing never skips the other", async () => {
		const { registerPlatformSchedules } = await import("./scans.server");
		registerPlatformSchedules();
		const backup = jobs.get("notify:backup-stale");
		const drill = jobs.get("notify:drill-stale");
		expect(backup?.pattern).toBe("0 8 * * *");
		expect(drill?.pattern).toBe("0 8 * * *");
		select.mockImplementation(() => {
			throw new Error("database down");
		});
		await expect(Promise.resolve().then(() => backup?.task())).rejects.toThrow(
			"database down",
		);
		await expect(Promise.resolve().then(() => drill?.task())).rejects.toThrow(
			"database down",
		);
		// Both reached the database on their own.
		expect(select).toHaveBeenCalledTimes(2);
	});
});
