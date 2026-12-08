import { beforeEach, describe, expect, it, vi } from "vitest";

/** Restore drill schedules: their own cron and minimum interval. */

const schedule = vi.fn();
const unschedule = vi.fn();

const state = vi.hoisted(() => ({
	/** Policy row the scheduled drill reads, and the saved one. */
	policy: null as Record<string, unknown> | null,
	existing: null as Record<string, unknown> | null,
	backup: null as Record<string, unknown> | null,
	drillable: [] as unknown[],
	refusal: null as Error | null,
	started: [] as unknown[],
	refused: [] as { error: unknown }[],
	app: { id: "app-1", teamId: "team-1", templateId: "demo", serverId: "s1" },
}));

vi.mock("@lingui/core/macro", () => ({
	msg: (descriptor: { id: string }) => descriptor,
}));
vi.mock("#/db/index.ts", () => {
	const returning = async () => [{ ...state.policy }];
	return {
		db: {
			select: () => ({
				from: () => ({
					where: () => ({ limit: async () => [state.policy] }),
				}),
			}),
			update: () => ({
				set: (values: Record<string, unknown>) => ({
					where: () =>
						Object.assign(Promise.resolve(), {
							returning: async () => {
								state.policy = { ...state.existing, ...values };
								return returning();
							},
						}),
				}),
			}),
			insert: () => ({
				values: (values: Record<string, unknown>) => ({
					returning: async () => {
						state.policy = { id: "p-new", ...values };
						return returning();
					},
				}),
			}),
		},
	};
});
vi.mock("#/config/server.ts", () => ({
	getConfig: () => ({
		BACKUP_DRILL_MIN_INTERVAL_MINUTES: 1440,
		BACKUP_MIN_INTERVAL_MINUTES: 60,
	}),
}));
vi.mock("#/server/services/scheduler.ts", () => ({ schedule, unschedule }));
vi.mock("#/features/servers/servers.server.ts", () => ({}));
vi.mock("./rclone.server", () => ({}));
vi.mock("#/features/apps/apps.server.ts", () => ({
	getAppRow: async () => state.app,
}));
vi.mock("#/features/deployments/deployments.server.ts", () => ({
	isServerBusy: () => false,
	onServerIdle: () => {},
}));
vi.mock("#/server/services/audit.ts", () => ({ audit: () => {} }));
vi.mock("./destinations.server", () => ({
	getDestinationRow: async () => ({ id: "dest", type: "s3" }),
}));
vi.mock("./jobs.server", () => ({ appPolicy: async () => state.existing }));
vi.mock("./self-backup.server", () => ({}));
vi.mock("./drill.server", () => ({
	assertDrillable: async (...args: unknown[]) => {
		state.drillable.push(args);
		if (state.refusal) throw state.refusal;
	},
	newestDrillableBackup: async () => state.backup,
	startBackupDrill: async (...args: unknown[]) => {
		state.started.push(args);
		if (state.refusal) throw state.refusal;
	},
	recordRefusedDrill: async (
		_policy: unknown,
		_backup: unknown,
		error: unknown,
	) => {
		state.refused.push({ error });
	},
}));

const { assertDrillSchedule, refreshDrillSchedule, saveAppPolicy } =
	await import("./policies.server");
const { withImplied } = await import("#/config/permissions.ts");
const { AppError } = await import("#/utils/error.ts");
const actor = (permissions: string[]) =>
	({
		teamId: "team-1",
		userId: "u1",
		permissions: new Set(withImplied(permissions as never)),
	}) as never;
const save = (who: never, drill: Record<string, unknown>) =>
	saveAppPolicy(who, {
		appId: "app-1",
		destinationId: "dest",
		cron: "0 3 * * *",
		keepLast: 7,
		keepDays: null,
		enabled: true,
		...drill,
	});

beforeEach(() => {
	schedule.mockClear();
	unschedule.mockClear();
	state.policy = null;
	state.existing = null;
	state.backup = null;
	state.drillable = [];
	state.refusal = null;
	state.started = [];
	state.refused = [];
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
		const policy = {
			id: "p1",
			target: "app",
			enabled: true,
			drillCron: "0 4 * * 0",
		};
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

	it("runs no drills for a paused backup schedule", () => {
		refreshDrillSchedule({
			id: "p2",
			target: "app",
			enabled: false,
			drillCron: "0 4 * * 0",
		} as never);
		expect(unschedule).toHaveBeenCalledWith("drill:p2");
		expect(schedule).not.toHaveBeenCalled();
	});
});

describe("saving drill settings", () => {
	it("needs backup.drill to change them, not only the schedule editor's permission", async () => {
		await expect(
			save(actor(["backup.policy.manage"]), { drillCron: "0 5 * * 0" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		// Other fields stay editable when the drill settings don't change.
		await expect(
			save(actor(["backup.policy.manage"]), {}),
		).resolves.toMatchObject({ drillCron: null });
	});

	it("checks the app can be drilled when the drill schedule is set", async () => {
		state.refusal = new AppError("BACKUP_RESTORE_GIT_CLONE");
		await expect(
			save(actor(["backup.policy.manage", "backup.drill"]), {
				drillCron: "0 5 * * 0",
			}),
		).rejects.toMatchObject({ code: "BACKUP_RESTORE_GIT_CLONE" });
		state.refusal = null;
		const saved = await save(actor(["backup.policy.manage", "backup.drill"]), {
			drillCron: "0 5 * * 0",
			drillServerId: null,
		});
		expect(saved.drillCron).toBe("0 5 * * 0");
		// Validated against the app itself (no backup yet).
		expect(state.drillable.at(-1)).toEqual([
			expect.anything(),
			expect.objectContaining({ appId: "app-1", templateId: "demo" }),
			{ id: "dest", type: "s3" },
			undefined,
		]);
	});

	it("refuses a database's drill settings without database.manage", async () => {
		state.app = { ...state.app, templateId: "database" };
		await expect(
			save(actor(["backup.policy.manage", "backup.drill"]), {
				drillCron: "0 5 * * 0",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		state.app = { ...state.app, templateId: "demo" };
	});
});

describe("scheduled drill run", () => {
	const scheduledRun = () => {
		refreshDrillSchedule(state.policy as never);
		return (schedule.mock.calls.at(-1)?.[2] as () => Promise<void>)();
	};
	const policy = {
		id: "p1",
		target: "app",
		enabled: true,
		drillCron: "0 4 * * 0",
		teamId: "team-1",
		userId: "u1",
		appId: "app-1",
		destinationId: "dest",
		drillServerId: null,
	};

	it("records a refused start as a failed drill (and notifies)", async () => {
		state.policy = { ...policy };
		state.backup = { id: "b1", serverId: "s1" };
		state.refusal = new AppError("BACKUP_RESTORE_VERSION_UNSUPPORTED", {
			template: "Demo",
			version: "1",
			minVersion: "2",
		});
		vi.spyOn(console, "error").mockImplementation(() => {});
		await scheduledRun();
		expect(state.refused).toEqual([
			{
				error: expect.objectContaining({
					code: "BACKUP_RESTORE_VERSION_UNSUPPORTED",
				}),
			},
		]);
	});

	it("starts nothing for a paused schedule", async () => {
		state.policy = { ...policy };
		state.backup = { id: "b1", serverId: "s1" };
		refreshDrillSchedule(state.policy as never);
		const run = schedule.mock.calls.at(-1)?.[2] as () => Promise<void>;
		state.policy = { ...policy, enabled: false };
		await run();
		expect(state.started).toEqual([]);
		expect(state.refused).toEqual([]);
	});
});
