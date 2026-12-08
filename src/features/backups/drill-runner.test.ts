import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Restore drill job (`runDrill`) against fakes: the restore itself is the
 * real path's seam (`deployArchive` + `restoreData` report hooks), the
 * comparison commands answer from the state below. A drill always removes
 * its throwaway copy (pass, fail, integrity error, cancel), never touches
 * the backed-up app, and records an honest result.
 */

vi.mock("@lingui/core/macro", () => ({
	msg: (descriptor: { id: string }) => descriptor,
}));

const state = vi.hoisted(() => ({
	/** The drill copy row (null once deleted). */
	copy: null as Record<string, unknown> | null,
	drillUpdates: [] as Record<string, unknown>[],
	deletedApps: [] as string[],
	commands: [] as string[],
	teardowns: [] as { appId: string; options: unknown; signal: unknown }[],
	events: [] as { id: string; params: Record<string, unknown> }[],
	logEvents: [] as string[],
	corrupt: [] as string[],
	fetched: 0,
	/** What the restored copy looks like. */
	targetStats: "2 10",
	actualRows: 2,
	freeKb: 10_000_000,
	failFetch: null as "integrity" | null,
	abortDuringRestore: false,
	teardownFails: false,
	sqlErrors: 0,
	inspect: true,
	controller: new AbortController(),
}));

const PRODUCTION = { id: "app-prod", folder: "demo-prod0001" };

vi.mock("#/db/index.ts", async () => {
	const { apps } = await import("#/db/schema/apps.ts");
	const { backupDrills } = await import("#/db/schema/backups.ts");
	return {
		db: {
			select: () => ({
				from: (table: unknown) => ({
					where: () => ({
						limit: async () =>
							table === apps && state.copy ? [{ ...state.copy }] : [],
					}),
				}),
			}),
			update: (table: unknown) => ({
				set: (values: Record<string, unknown>) => ({
					where: async () => {
						if (table === backupDrills) state.drillUpdates.push(values);
					},
				}),
			}),
			delete: (table: unknown) => ({
				where: async () => {
					if (table === apps && state.copy) {
						state.deletedApps.push(String(state.copy.id));
						state.copy = null;
					}
				},
			}),
		},
	};
});

vi.mock("#/features/apps/app-jobs.server.ts", () => ({
	run: async (
		_executor: unknown,
		_ctx: unknown,
		command: string,
		failure: string,
	) => {
		state.commands.push(command);
		if (command.includes("DockerRootDir")) return "/var/lib/docker\n";
		if (command.includes("df -Pk")) return `${state.freeKb}\n${state.freeKb}\n`;
		if (command.includes("tar -tvf")) return "2 10\n";
		if (command.includes("find /dst")) return `${state.targetStats}\n`;
		if (command.includes("FROM stdin")) {
			return 'D "app"\nC 2 "public"."users" ("id") FROM stdin;\n';
		}
		if (command.includes("query_to_xml")) {
			const hex = (text: string) => Buffer.from(text).toString("hex");
			return `${hex("app")} ${hex("public")} ${hex("users")} ${state.actualRows}\n`;
		}
		throw new Error(`unexpected command (${failure}): ${command}`);
	},
	startAppJob: vi.fn(),
	teardownApp: async (
		_executor: unknown,
		app: { id: string },
		options: unknown,
		ctx: { signal?: unknown },
	) => {
		state.teardowns.push({ appId: app.id, options, signal: ctx.signal });
		if (state.teardownFails) throw new Error("docker down failed");
	},
}));
vi.mock("#/features/apps/apps.server.ts", () => ({
	createAppRecord: vi.fn(),
	getAppRow: vi.fn(),
	getAppServer: async () => ({ id: "server-1" }),
}));
vi.mock("#/features/servers/servers.server.ts", () => ({
	getExecutor: async () => ({ close: () => {} }),
}));
vi.mock("#/features/settings/instance-identity.server.ts", () => ({
	requireInstanceId: async () => "instance",
}));
vi.mock("#/server/services/server-setup.ts", () => ({
	assertServerOwned: async () => {},
}));
vi.mock("#/server/services/audit.ts", () => ({ audit: () => {} }));
vi.mock("#/server/services/events/bus.ts", () => ({
	emitEvent: (event: { id: string; params: Record<string, unknown> }) =>
		state.events.push(event),
}));
vi.mock("./rclone.server", () => ({
	newWorkDir: () => "/opt/nitrobase/backup-work/drill-0123456789ab",
	openRclone: async () => ({
		workDir: "/opt/nitrobase/backup-work/drill-0123456789ab",
		redact: (text: string) => text,
		close: async () => {},
	}),
}));
vi.mock("./backups.server", () => ({
	getBackupRow: vi.fn(),
	toolsImage: () => ({ image: "tools:1", baseImage: "alpine" }),
}));
vi.mock("./destinations.server", () => ({
	getDestinationRow: vi.fn(),
	pickServer: vi.fn(),
}));

vi.mock("./restore.server", async () => {
	const { AppError } = await import("#/utils/error.ts");
	const { postgresStrategy } = await import(
		"#/server/services/backup/strategy.ts"
	);
	class ArchiveIntegrityError extends AppError<"ARCHIVE_CORRUPT"> {
		constructor() {
			super("ARCHIVE_CORRUPT", { reason: "checksum" });
		}
	}
	return {
		ArchiveIntegrityError,
		cloneSource: vi.fn(),
		markCorrupt: async (backup: { id: string }) => {
			state.corrupt.push(backup.id);
		},
		fetchArchive: async () => {
			state.fetched += 1;
			if (state.failFetch === "integrity") throw new ArchiveIntegrityError();
			return {
				manifest: {
					app: { templateId: "demo" },
					members: [{ path: "volumes/0.tar", kind: "volume", size: 10 }],
				},
				env: {},
			};
		},
		// The real restore calls these from its beforeUp step.
		restoreData:
			(
				_session: unknown,
				_fetched: unknown,
				_ctx: unknown,
				options: {
					newApp?: boolean;
					report: {
						dataRestored: (input: unknown) => Promise<void>;
						databaseLoaded: (input: unknown) => Promise<void>;
					};
				},
			) =>
			async () => {
				if (!options.newApp) throw new Error("a drill restores a new app");
				const { report } = options;
				await report.dataRestored({
					executor: {},
					targets: [
						{
							member: "volumes/0.tar",
							target: "demo-drill0001_data",
							source: "data",
							volume: true,
						},
					],
					skipped: [],
				});
				const strategy = postgresStrategy({
					id: "postgres-cluster",
					user: "postgres",
					database: "postgres",
				});
				if (!state.inspect) strategy.inspect = undefined;
				await report.databaseLoaded({
					executor: {},
					strategy,
					container: "demo-drill0001-db",
					dumpMember: "db/cluster.sql",
					sqlErrors: state.sqlErrors,
				});
			},
		deployArchive: async (
			_app: unknown,
			_fetched: unknown,
			options: { beforeUp: () => Promise<void>; dataOnly?: boolean },
		) => {
			if (!options.dataOnly) throw new Error("a drill must be data-only");
			await options.beforeUp();
			if (state.abortDuringRestore) {
				state.controller.abort();
				return { success: false, error: new AppError("JOB_CANCELLED") };
			}
			return { success: true };
		},
	};
});

const { runDrill, staleDrillFilter } = await import("./drill.server");

const backup = {
	id: "backup-1",
	teamId: "team-1",
	appId: PRODUCTION.id,
	appName: "Demo",
	path: "demo/20261201T000000Z-backup01.tar.zst",
	checksum: "a".repeat(64),
	sizeBytes: 1000,
	createdAt: new Date("2026-12-01T00:00:00Z"),
};

function ctx() {
	return {
		deploymentId: "dep-1",
		event: (code: string) => state.logEvents.push(code),
		log: () => {},
		signal: state.controller.signal,
		setWorkDir: async () => {},
		setCancelState: () => {},
	} as never;
}

const drill = () =>
	runDrill(
		{
			drillId: "drill-1",
			backup: backup as never,
			destination: { id: "dest", type: "s3" } as never,
			copyId: "app-copy",
		},
		ctx(),
	);

const finalRow = () => state.drillUpdates.at(-1) as Record<string, unknown>;

beforeEach(() => {
	Object.assign(state, {
		copy: {
			id: "app-copy",
			folder: "demo-drill0001",
			templateId: "demo",
			drillId: "drill-1",
			serverId: "server-1",
		},
		drillUpdates: [],
		deletedApps: [],
		commands: [],
		teardowns: [],
		events: [],
		logEvents: [],
		corrupt: [],
		fetched: 0,
		targetStats: "2 10",
		actualRows: 2,
		freeKb: 10_000_000,
		failFetch: null,
		abortDuringRestore: false,
		teardownFails: false,
		sqlErrors: 0,
		inspect: true,
		controller: new AbortController(),
	});
});

describe("restore drill job", () => {
	it("passes when files and rows match, then removes the copy", async () => {
		const outcome = await drill();
		expect(outcome).toEqual({ success: true });
		expect(finalRow().status).toBe("passed");
		expect(finalRow().checks).toEqual([
			expect.objectContaining({ kind: "archive", status: "passed" }),
			expect.objectContaining({
				kind: "volume",
				name: "data",
				status: "passed",
				expected: { files: 2, bytes: 10 },
			}),
			expect.objectContaining({ kind: "database", status: "passed" }),
			expect.objectContaining({
				kind: "table",
				name: "public.users",
				scope: "app",
				status: "passed",
			}),
		]);
		expect(state.teardowns).toEqual([
			{
				appId: "app-copy",
				options: { wipeData: true, removeImages: false },
				signal: undefined,
			},
		]);
		expect(state.deletedApps).toEqual(["app-copy"]);
		expect(state.events.map((event) => event.id)).toEqual([
			"backup.drill_passed",
		]);
	});

	it("fails on a row count mismatch and still removes the copy", async () => {
		state.actualRows = 1;
		const outcome = await drill();
		expect(outcome.success).toBe(false);
		expect(finalRow()).toMatchObject({
			status: "failed",
			errorCode: "DRILL_CHECKS_FAILED",
		});
		expect(state.deletedApps).toEqual(["app-copy"]);
		expect(state.events[0]).toMatchObject({
			id: "backup.drill_failed",
			params: { target: "Demo" },
		});
	});

	it("fails on missing files", async () => {
		state.targetStats = "1 5";
		await drill();
		expect(finalRow().status).toBe("failed");
		expect(state.deletedApps).toEqual(["app-copy"]);
	});

	it("warns on SQL errors and on a database it cannot compare", async () => {
		state.sqlErrors = 3;
		state.inspect = false;
		const outcome = await drill();
		expect(outcome).toEqual({ success: true });
		expect(finalRow().status).toBe("warning");
		expect(finalRow().checks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "database",
					status: "warning",
					reason: expect.objectContaining({
						code: "DRILL_DATABASE_SQL_ERRORS",
					}),
				}),
				expect.objectContaining({
					kind: "database",
					status: "skipped",
					reason: expect.objectContaining({
						code: "DRILL_DATABASE_NOT_COMPARED",
					}),
				}),
			]),
		);
	});

	it("marks a corrupt archive and removes the copy", async () => {
		state.failFetch = "integrity";
		await drill();
		expect(state.corrupt).toEqual(["backup-1"]);
		expect(finalRow()).toMatchObject({
			status: "failed",
			errorCode: "ARCHIVE_CORRUPT",
		});
		expect(state.deletedApps).toEqual(["app-copy"]);
	});

	it("refuses to start without enough disk space (nothing downloaded)", async () => {
		state.freeKb = 1;
		await drill();
		expect(state.fetched).toBe(0);
		expect(finalRow()).toMatchObject({
			status: "failed",
			errorCode: "DRILL_DISK_SPACE",
		});
		expect(state.deletedApps).toEqual(["app-copy"]);
	});

	it("removes the copy after a cancel, without the job's abort signal", async () => {
		state.abortDuringRestore = true;
		const outcome = await drill();
		expect(outcome.success).toBe(false);
		expect(finalRow().status).toBe("cancelled");
		expect(state.teardowns).toHaveLength(1);
		expect(state.teardowns[0].signal).toBeUndefined();
		expect(state.deletedApps).toEqual(["app-copy"]);
		// No notification for a drill the owner cancelled.
		expect(state.events).toEqual([]);
	});

	it("fails, loudly, when the copy cannot be removed (the sweep retries)", async () => {
		state.teardownFails = true;
		const outcome = await drill();
		expect(outcome.success).toBe(false);
		expect(finalRow()).toMatchObject({
			status: "failed",
			errorCode: "DRILL_TEARDOWN_FAILED",
		});
		expect(finalRow().checks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "cleanup", status: "failed" }),
			]),
		);
		expect(state.deletedApps).toEqual([]);
		expect(state.logEvents).toContain("drill.teardown_failed");
		expect(state.events.map((event) => event.id)).toEqual([
			"backup.drill_failed",
		]);
	});

	it("a leftover copy fails even a cancelled drill", async () => {
		state.teardownFails = true;
		state.abortDuringRestore = true;
		await drill();
		expect(finalRow().status).toBe("failed");
		expect(state.events.map((event) => event.id)).toEqual([
			"backup.drill_failed",
		]);
	});

	it("never acts on the backed-up app", async () => {
		await drill();
		expect(state.teardowns.map((item) => item.appId)).toEqual(["app-copy"]);
		for (const command of state.commands) {
			expect(command).not.toContain(PRODUCTION.folder);
		}
	});
});

describe("drill rows left running", () => {
	it("count as dead when their job's row is gone (pruned), ended, or missing", async () => {
		const { PgDialect } = await import("drizzle-orm/pg-core");
		const condition = staleDrillFilter(new Date(0));
		if (!condition) throw new Error("no condition");
		const { sql } = new PgDialect().sqlToQuery(condition);
		expect(sql).toContain('"backup_drills"."deployment_id" is null');
		expect(sql).toContain('"deployments"."id" is null');
		expect(sql).toContain('"deployments"."status" in');
		expect(sql).toContain('"backup_drills"."started_at" <');
	});
});
