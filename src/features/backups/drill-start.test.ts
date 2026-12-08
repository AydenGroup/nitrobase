import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Starting a restore drill: refused like "restore as a new app", on the
 * app's server by default, as a job of the hidden copy (never of the
 * backed-up app); rows removed again when the job cannot start.
 */

vi.mock("@lingui/core/macro", () => ({
	msg: (descriptor: { id: string }) => descriptor,
}));

const state = vi.hoisted(() => ({
	backup: {} as Record<string, unknown>,
	destinationType: "s3",
	created: [] as { input: Record<string, unknown>; extra: unknown }[],
	jobs: [] as { appId: string; type: string; lock?: string }[],
	failUpdate: false,
	busy: false,
	deleted: [] as string[],
	picked: [] as (string | undefined)[],
}));

vi.mock("#/db/index.ts", async () => {
	const { apps } = await import("#/db/schema/apps.ts");
	const { backupDrills } = await import("#/db/schema/backups.ts");
	return {
		db: {
			insert: () => ({
				values: () => ({ returning: async () => [{ id: "drill-1" }] }),
			}),
			update: () => ({
				set: () => ({
					where: async () => {
						if (state.failUpdate) throw new Error("connection lost");
					},
				}),
			}),
			delete: (table: unknown) => ({
				where: async () => {
					state.deleted.push(
						table === apps ? "app" : table === backupDrills ? "drill" : "?",
					);
				},
			}),
		},
	};
});
vi.mock("#/server/services/audit.ts", () => ({ audit: () => {} }));
vi.mock("./backups.server", () => ({
	getBackupRow: async () => ({ ...state.backup }),
	toolsImage: () => ({}),
}));
vi.mock("./destinations.server", () => ({
	getDestinationRow: async () => ({ id: "dest", type: state.destinationType }),
	pickServer: async (_actor: unknown, id?: string) => {
		state.picked.push(id);
		return { id: id ?? "first", status: "ready", teamId: "team-1" };
	},
}));
vi.mock("./restore.server", () => ({
	cloneSource: async () => ({ templateId: "demo", custom: null }),
	ArchiveIntegrityError: class extends Error {},
}));
vi.mock("#/features/apps/apps.server.ts", () => ({
	getAppRow: async () => ({ id: "app-prod", serverId: "server-app" }),
	getAppServer: async () => ({}),
	createAppRecord: async (
		_actor: unknown,
		input: Record<string, unknown>,
		extra: unknown,
	) => {
		state.created.push({ input, extra });
		return {
			id: "app-copy",
			name: "Demo (restore drill)",
			serverId: input.serverId,
		};
	},
}));
vi.mock("#/features/apps/app-jobs.server.ts", () => ({
	run: vi.fn(),
	teardownApp: vi.fn(),
}));
vi.mock("#/features/deployments/deployments.server.ts", async () => {
	const { AppError } = await import("#/utils/error.ts");
	return {
		registerJobRecovery: () => {},
		redactingContext: (ctx: unknown) => ctx,
		startJob: async (params: {
			appId: string;
			type: string;
			lock?: string;
		}) => {
			if (state.busy) throw new AppError("SERVER_BUSY");
			state.jobs.push({
				appId: params.appId,
				type: params.type,
				lock: params.lock,
			});
			return { deploymentId: "dep-1" };
		},
	};
});

const { startBackupDrill } = await import("./drill.server");
const { withImplied } = await import("#/config/permissions.ts");
const actorWith = (permissions: string[]) =>
	({
		teamId: "team-1",
		userId: "user-1",
		permissions: new Set(withImplied(permissions as never)),
	}) as never;
const actor = actorWith(["backup.drill"]);

beforeEach(() => {
	state.backup = {
		id: "backup-1",
		teamId: "team-1",
		appId: "app-prod",
		serverId: "server-backup",
		appName: "Demo",
		status: "success",
		kind: "full",
		path: "demo/x.tar.zst",
		checksum: "a".repeat(64),
		version: "1.0.0",
		createdAt: new Date(),
	};
	state.destinationType = "s3";
	state.created = [];
	state.jobs = [];
	state.busy = false;
	state.deleted = [];
	state.picked = [];
	state.failUpdate = false;
});

describe("startBackupDrill", () => {
	it("restores into a hidden copy on the app's server, as the copy's job", async () => {
		const started = await startBackupDrill(actor, { backupId: "backup-1" });
		expect(started).toEqual({ drillId: "drill-1", deploymentId: "dep-1" });
		expect(state.picked).toEqual(["server-app"]);
		expect(state.created[0].extra).toEqual({ drillId: "drill-1" });
		expect(state.created[0].input).toMatchObject({
			templateId: "demo",
			serverId: "server-app",
			acknowledged: true,
		});
		// The copy's own lock: the server's other jobs keep running.
		expect(state.jobs).toEqual([
			{ appId: "app-copy", type: "backup_drill", lock: "app" },
		]);
	});

	it("keeps the copy and the drill row once its job runs, even if a later step fails", async () => {
		state.failUpdate = true;
		vi.spyOn(console, "warn").mockImplementation(() => {});
		await expect(
			startBackupDrill(actor, { backupId: "backup-1" }),
		).resolves.toEqual({ drillId: "drill-1", deploymentId: "dep-1" });
		expect(state.deleted).toEqual([]);
	});

	it("refuses without the drill permission, before creating anything", async () => {
		await expect(
			startBackupDrill(actorWith(["backup.view"]), { backupId: "backup-1" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(state.created).toEqual([]);
	});

	it("backup.drill brings app.deploy (the copy is an app on a server)", () => {
		expect(withImplied(["backup.drill"])).toContain("app.deploy");
	});

	it("runs on another server when asked", async () => {
		await startBackupDrill(actor, {
			backupId: "backup-1",
			serverId: "server-other",
		});
		expect(state.picked).toEqual(["server-other"]);
	});

	it("runs a server-folder backup on the server that holds it", async () => {
		state.destinationType = "local";
		await startBackupDrill(actor, { backupId: "backup-1" });
		expect(state.picked).toEqual(["server-backup"]);
	});

	it("refuses a server-folder backup on another server", async () => {
		state.destinationType = "local";
		await expect(
			startBackupDrill(actor, {
				backupId: "backup-1",
				serverId: "server-other",
			}),
		).rejects.toMatchObject({ code: "BACKUP_RESTORE_LOCAL_ONLY" });
		expect(state.created).toEqual([]);
	});

	it("refuses an unsuccessful or panel backup", async () => {
		state.backup.status = "failed";
		await expect(
			startBackupDrill(actor, { backupId: "backup-1" }),
		).rejects.toMatchObject({ code: "BACKUP_RESTORE_NOT_SUCCESSFUL" });
		state.backup.status = "success";
		state.backup.kind = "panel";
		await expect(
			startBackupDrill(actor, { backupId: "backup-1" }),
		).rejects.toMatchObject({ code: "BACKUP_RESTORE_NOT_SUCCESSFUL" });
	});

	it("removes the copy and the drill row when the server is busy", async () => {
		state.busy = true;
		await expect(
			startBackupDrill(actor, { backupId: "backup-1" }),
		).rejects.toMatchObject({ code: "SERVER_BUSY" });
		expect(state.deleted).toEqual(["app", "drill"]);
	});
});
